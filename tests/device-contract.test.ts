// The wire contract between the coordinator's device API and the app. One invented scenario runs through the real
// companion request handling; the JSON body of each GET route the app decodes is kept in tests/fixtures/device-contract/.
// ios/UmpiTests/ContractTests.swift decodes the same files with the app's own types, so a renamed or removed field
// fails one of the two suites. To accept a change: `npm run contract:update`, review the diff, and update the Swift
// types and ContractTests.swift when the app must read the new shape.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type AgentEvent } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { VaultAgent } from "@obsy/agent";
import { initVault, webEnvironment } from "@obsy/core";
import { R2Storage, type R2BucketLike } from "@obsy/storage-r2";
import type { Capability } from "../src/shared/companion.js";
import { sourceRevision } from "../src/shared/core-context.js";
import { DEFAULT_VAULT_SCOPE } from "../src/shared/vault-planning.js";
import { ChatLog } from "../src/worker/chat.js";
import { CompanionStore } from "../src/worker/companion-store.js";
import { companionRequest, type CompanionHttpContext } from "../src/worker/companion-http.js";
import { companionRole } from "../src/worker/companion-routes.js";
import { coreContextTools, proposeMemoryUpdate, replaceCoreContext } from "../src/worker/core-context.js";
import { deviceMemoryReviews, reconcileMemoryTelegram } from "../src/worker/memory-telegram.js";
import { ObsyVaultClient } from "../src/worker/obsy-vault.js";
import { SpeechRelay, type SpeechFrame } from "../src/worker/speech-relay.js";
import { SpeechWordStore } from "../src/worker/speech-words.js";
import { Store, type Database } from "../src/worker/store.js";
import { T3ActionRequests } from "../src/worker/t3-actions.js";
import { CLOUD_HOST_SUFFIX, T3CodeStore, type T3Thread } from "../src/worker/t3-code.js";
import { validateUiSpec } from "../src/worker/ui-spec.js";
import { widgetStamp, WidgetStore, type WidgetContent } from "../src/worker/widget.js";

const FIXTURES = new URL("./fixtures/device-contract/", import.meta.url);
const UPDATE = process.env.UPDATE_DEVICE_CONTRACT === "1";
const UPDATE_HINT = "If the change is intended, run `npm run contract:update`, review the diff of tests/fixtures/device-contract/, and update the app's Swift types and ios/UmpiTests/ContractTests.swift when the app must read the new shape.";
/** The fixed time of the scenario: every time stamp in the fixtures comes from it. */
const NOW = Date.parse("2030-04-08T09:30:00.000Z");
const DAY = "2030-04-08";
const TOKEN = "contract-device-token-0123456789abcdefghijk";
const capabilities: Capability[] = [{ id: "notification.schedule", version: 1, status: "available" }, { id: "notification.cancel", version: 1, status: "available" }];

function database(sqlite: DatabaseSync): Database {
  let depth = 0;
  return {
    all: <T extends object>(query: string, ...bindings: (string | number | null)[]) => sqlite.prepare(query).all(...bindings) as T[],
    transaction: <T>(run: () => T): T => {
      const savepoint = `contract_${depth++}`; sqlite.exec(`SAVEPOINT ${savepoint}`);
      try { const value = run(); sqlite.exec(`RELEASE ${savepoint}`); return value; }
      catch (error) { sqlite.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`); throw error; }
      finally { depth--; }
    },
  };
}

/** The parts of an R2 binding that the obsy vault uses. */
class MemoryR2 implements R2BucketLike {
  private readonly objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  private next = 0;
  async get(key: string) { const object = this.objects.get(key); return object ? { etag: object.etag, arrayBuffer: async () => object.bytes.slice().buffer } : null; }
  async put(key: string, value: Uint8Array, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
    const current = this.objects.get(key);
    if (options?.onlyIf?.etagDoesNotMatch === "*" && current) return null;
    if (options?.onlyIf?.etagMatches !== undefined && current?.etag !== options.onlyIf.etagMatches) return null;
    const etag = `etag-${++this.next}`;
    this.objects.set(key, { bytes: value.slice(), etag });
    return { etag };
  }
  async delete(key: string) { this.objects.delete(key); }
  async list(options: { prefix?: string; startAfter?: string; cursor?: string; limit?: number } = {}) {
    const after = options.cursor ?? options.startAfter ?? "", limit = options.limit ?? 1000;
    const keys = [...this.objects.keys()].filter(key => key.startsWith(options.prefix ?? "") && key > after).sort();
    const page = keys.slice(0, limit), truncated = keys.length > limit;
    return { objects: page.map(key => ({ key })), truncated, ...(truncated ? { cursor: page.at(-1)! } : {}) };
  }
}

/** A T3 Code machine's MCP endpoint with invented threads, answered without a network. */
function machineServer(): typeof fetch {
  const tool = (name: string, args: Record<string, unknown>): unknown => {
    if (name === "t3_project_list") return { projects: [{ projectId: "proj-garden", title: "garden-planner" }] };
    if (name === "t3_thread_list") return { threads: [
      { threadId: "thread-beds", projectId: "proj-garden", title: "Add raised bed layout", status: "waiting", settled: false, createdAt: "2030-04-07T15:00:00.000Z", updatedAt: "2030-04-08T09:10:00.000Z", model: "model-a", branch: "feature/beds", pullRequests: [{ number: 4 }] },
      { threadId: "thread-review", projectId: "proj-garden", title: "Review watering schedule", status: "completed", settled: true, parentThreadId: "thread-beds", updatedAt: "2030-04-08T08:00:00.000Z" },
    ] };
    if (name === "t3_thread_read") return { thread: { threadId: args.threadId, projectId: "proj-garden", title: "Add raised bed layout", status: "waiting", settled: false, itemCount: 2 },
      items: [{ position: 0, type: "user_message", createdBy: "user", text: "Lay out four beds along the fence.", updatedAt: "2030-04-08T09:00:00.000Z" },
        { position: 1, type: "assistant_message", createdBy: "agent", text: "Which bed width do you want?", textTruncated: true, updatedAt: "2030-04-08T09:10:00.000Z" }],
      nextPosition: 2, hasMore: false };
    if (name === "t3_pending_request" && args.action === "list") return { requestIds: ["question-width"] };
    if (name === "t3_pending_request" && args.action === "read") return { requestId: args.requestId, questions: [{ id: "width", header: "Width", question: "Which bed width do you want?",
      options: [{ label: "90 cm", description: "Easy to reach across", value: "90" }, { label: "120 cm" }], multiSelect: false, allowCustomAnswer: true }] };
    throw new Error(`unknown tool ${name}`);
  };
  const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json", ...headers } });
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.method === "DELETE") return new Response(null, { status: 200 });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const message = await request.json() as { id?: number; method: string; params?: { name: string; arguments: Record<string, unknown>; protocolVersion?: string } };
    if (message.method === "initialize") return json({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params!.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "T3 Code", version: "0.1.6" } } }, { "mcp-session-id": "session-1" });
    if (message.id === undefined) return new Response(null, { status: 202 });
    if (message.method === "tools/call") return json({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: JSON.stringify(tool(message.params!.name, message.params!.arguments)) }] } });
    return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no" } });
  };
}

/** Owner, chat, companion, T3, memory, notes, and widget state, all invented, behind the real companion request handling. */
async function scenario(t: TestContext) {
  // Fixed time and IDs, so each run writes the same files.
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  let uuids = 0;
  t.mock.method(globalThis.crypto, "randomUUID", () => `${(++uuids).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000` as `${string}-${string}-${string}-${string}-${string}`);

  const directory = await mkdtemp(join(tmpdir(), "umpi-device-contract-"));
  const sqlite = new DatabaseSync(join(directory, "state.sqlite"));
  const db = database(sqlite);
  const owner = new Store(db); owner.setSession("control", "control-session"); owner.setSession("telegram", "telegram-session");
  const chat = new ChatLog(db, () => Date.now()); owner.chat = chat;
  const companion = new CompanionStore(owner);
  const speechWords = new SpeechWordStore(db);
  const widgets = new WidgetStore(db, () => Date.now());

  // Memory reviews live in the Pi harness, as in the coordinator.
  const models = createModels();
  models.setProvider(fauxProvider({ provider: "device-contract-test", tokensPerSecond: Infinity }).provider);
  const registry = createRegistry();
  registry.install({ name: "memory", tools: coreContextTools() });
  const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "pi.sqlite")), { models, registry, settings: { compaction: { enabled: false }, retry: { enabled: false } } }, BACKGROUND_CONTEXT);
  t.after(async () => { await harness.close(BACKGROUND_CONTEXT); sqlite.close(); await rm(directory, { recursive: true, force: true }); });

  // Two of Umpi's cloud machines: one awake, read over MCP, and one asleep with the threads it had.
  const asleepThreads: T3Thread[] = [{ threadId: "thread-pots", title: "Sort seed pots by size", status: "idle", settled: true, updatedAt: "2030-04-06T18:00:00.000Z" }];
  const t3 = new T3CodeStore(db, machineServer(), () => Date.now());
  t3.cloud = { async prepare() {}, asleep: id => id === "cloud-shed" ? { threads: asleepThreads } : undefined };
  t3.registerCloud("cloud-bench", "Bench", "machine-token-bench");
  t3.registerCloud("cloud-shed", "Shed", "machine-token-shed", 10);
  const t3Requests = new T3ActionRequests(db, owner, t3, () => Date.now());

  // Today's note in an obsy vault.
  const bucket = new MemoryR2(), storage = new R2Storage(bucket, { prefix: "vault/" });
  await initVault(storage, webEnvironment());
  const device = new VaultAgent({ storage, env: webEnvironment(), actor: { id: "device" }, presence: { mode: "ignore" } });
  assert.equal((await device.createIfAbsent(`journals/${DAY}.md`, "# Apr 8th, 2030\n\n## Tasks\n- [ ] Water the tomato seedlings\n- [x] Order compost\n")).status, "committed");
  const vault = new ObsyVaultClient(bucket, "vault/", DEFAULT_VAULT_SCOPE);

  companion.extraState = () => ({ widget: widgetStamp({ chosen: widgets.current()?.setAt ?? null, actions: widgets.actions(), waiting: 0, reminders: [], day: DAY, noteChanges: widgets.noteChanges() }) });

  const context: CompanionHttpContext = {
    companion, config: { UMPI_CONTROL_TOKEN: "control-".repeat(8), UMPI_EXECUTOR_TOKEN: "executor-".repeat(8) }, chat, speechWords, t3,
    async wake() {}, async requireModel() {}, async interrupt() { return undefined; },
    async admitApp(id, deviceId, message) {
      companion.requireDevice(deviceId);
      return owner.admit(id, message.text, "telegram", "telegram-session", { kind: message.voice ? "app-voice" : "app-text", ...(message.media ? { media: message.media } : {}) });
    },
    async readFile(name, bytes) { return { name, text: new TextDecoder().decode(bytes), truncated: false }; },
    async press() { return { text: "" }; },
    today: async day => vault.readDay(day ?? DAY),
    async setTask() { return {}; },
    // The coordinator's widgetContent (a private method of the Durable Object) answers this way while Umpi's choice holds.
    widget: async (): Promise<WidgetContent> => {
      const chosen = widgets.current()!;
      return { items: chosen.items, source: "umpi", updatedAt: chosen.setAt, actions: widgets.actions(), ...(chosen.note ? { note: chosen.note } : {}) };
    },
    async setWidgetActions(value) { return { actions: widgets.setActions(value) }; },
    t3Requests: () => t3Requests.recent(),
    async t3Act() { return {}; },
    async decideT3() { return { text: "" }; },
    memoryReviews: () => deviceMemoryReviews(harness, BACKGROUND_CONTEXT, owner),
    async decideMemory() { return { text: "" }; },
    async cloud() { return {}; },
  };

  const send = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await companionRequest(new Request(`https://coordinator.example${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), context);
    assert.ok(response, `${method} ${path} is a companion route`);
    assert.ok(response.ok, `${method} ${path} answered ${response.status}`);
    return response.json() as Promise<unknown>;
  };

  // The paired phone, and what it shows in state: a workflow, a device action, a job, and a reminder.
  companion.claimPairing({ code: companion.createPairing()!.code, token: TOKEN, deviceId: "phone-contract", label: "Test phone", capabilities });
  await send("/api/device/register", { capabilities });
  await send("/api/device/changes", { operationId: "create-watering", workflowId: "watering", expectedRevision: 0, kind: "create",
    definition: { id: "watering", title: "Watering", fields: [{ id: "note", label: "Note", kind: "text" }, { id: "done", label: "Done", kind: "toggle" }], actions: [] }, values: { note: "Back beds first", done: false } });
  companion.requestAction({ id: "notify-watering", deviceId: "phone-contract", capability: "notification.schedule", input: { notificationId: "note-watering", title: "Watering", body: "Back beds first", date: "2030-04-08T18:00:00Z" } });
  owner.createJob({ jobId: "job-backup", command: "printf backup", cwd: "/workspace", timeoutMs: 60_000, createdAt: new Date().toISOString() }, "telegram", "telegram-session");
  owner.createReminder("reminder-seedlings", "Water the tomato seedlings", "2030-04-08T17:00:00.000Z", "telegram");

  // The chat: app messages, a reply with a UI block, a question, and Umpi's T3 and memory review cards with buttons.
  const asked = await send("/api/device/messages", { id: "msg-1", text: "Plan the beds for this week", sentAt: "2030-04-08T09:20:00.000Z" }) as { id: string };
  await send("/api/device/messages", { id: "msg-2", text: "Also check the shed machine", voice: true, media: { kind: "voice", seconds: 4 } });
  const block = validateUiSpec({ type: "card", title: "This week", children: [{ type: "list", style: "checklist", items: [{ title: "Water seedlings", checked: false }, { title: "Order compost", checked: true }] }] });
  assert.ok(block.ok);
  chat.attachUi(asked.id, block.spec, 3);
  owner.settle(asked.id, "Here is the week. Seedlings first.");
  // Asked after the app messages, so it is still open: an owner message answers a pending question.
  owner.createChoice("choice-mulch", "Which mulch for the beds?", ["Straw", "Wood chips"], "telegram", "telegram-session");
  t3Requests.request("cloud-bench", { kind: "send", threadId: "thread-beds", message: "Use 90 cm beds." }, "The owner chose the width.", "Add raised bed layout");
  const before = { id: "garden", kind: "preferences" as const, text: "Water in the evening.", source: { path: "Topics/Garden.md", heading: "Garden", revision: await sourceRevision("Water in the evening.") }, pendingSource: false };
  await replaceCoreContext(harness, BACKGROUND_CONTEXT, { expectedRevision: 0, blocks: [before] });
  await proposeMemoryUpdate(harness, BACKGROUND_CONTEXT, { id: "review-garden", expectedRevision: 1, blockId: before.id, text: "Water in the morning.", reason: "The owner said mornings suit the beds better.", conversationId: "telegram-session" });
  await reconcileMemoryTelegram(harness, BACKGROUND_CONTEXT, owner);

  // Settings the app reads back: speech words, the chat's notify setting, and Umpi's widget choice.
  await send("/api/device/speech-words", { expectedVersion: 1, words: ["Kohlrabi", "Hügelkultur"] }, "PUT");
  await send("/api/device/chat/settings", { expectedVersion: 1, notify: "app" }, "PUT");
  widgets.set({ items: [{ title: "Water seedlings", detail: "Before 18:00", symbol: "drop", link: "today" }, { title: "Mulch question", symbol: "hand.raised", link: "work" }], hours: 6, note: "Garden day" });
  await send("/api/device/widget/actions", { actions: ["voice", "today", "work"] }, "PUT");

  return { send, revision: () => companion.snapshot("phone-contract").revision };
}

/** Reply frames of the chat socket, from the real relay fed invented agent events. The `chat` frame is built inline in chat-socket.ts and is not covered. */
function replyFrames(): SpeechFrame[] {
  const frames: SpeechFrame[] = [];
  const relay = new SpeechRelay("message:telegram:app:contract", frame => frames.push(frame), "reply");
  const event = (value: object) => value as unknown as AgentEvent;
  relay.handle([event({ type: "submission", record: { id: "s-1", conversationId: "c", requestId: "message:telegram:app:contract", type: "input", status: "placed" } }), event({ type: "run_start", inputs: ["s-1"] }),
    event({ type: "message_start", message: { role: "assistant", content: [] } }), event({ type: "message_update", usage: {}, changes: [{ type: "text_delta", contentIndex: 0, delta: "Checking the beds." }] }),
    event({ type: "tool_execution_start", toolCallId: "t", toolName: "calendar_events", args: {} }), event({ type: "run_end", inputs: ["s-1"] })]);
  return frames;
}

/**
 * Pretty JSON, in the order the coordinator wrote the keys. Hashes (operation IDs, a note's revision) have the shape of a
 * push device token, which `check:publishable` reports, so each is written as a stand-in of the same shape: 64
 * hexadecimal characters with "deadbeef" in them. One hash has one stand-in across all files, so IDs still match.
 */
function renderer(): (value: unknown) => string {
  const standIns = new Map<string, string>();
  return value => `${JSON.stringify(value, null, 2)}\n`.replace(/(?<![0-9A-Za-z])[0-9a-f]{64}(?![0-9A-Za-z])/g, hash => {
    if (!standIns.has(hash)) standIns.set(hash, `deadbeef${(standIns.size + 1).toString(16).padStart(56, "0")}`);
    return standIns.get(hash)!;
  });
}

test("the device API answers the shapes the app decodes (tests/fixtures/device-contract)", async t => {
  const { send, revision } = await scenario(t);
  const routes: [name: string, path: string][] = [
    ["state", "/api/device/state"],
    ["chat", "/api/device/chat?limit=50"],
    ["chat-settings", "/api/device/chat/settings"],
    ["speech-words", "/api/device/speech-words"],
    ["today", `/api/device/today?day=${DAY}`],
    ["widget", "/api/device/widget"],
    ["t3", "/api/device/t3"],
    ["t3-threads", "/api/device/t3/threads"],
    ["t3-thread", "/api/device/t3/thread?machine=cloud-bench&id=thread-beds"],
    ["t3-questions", "/api/device/t3/questions?machine=cloud-bench&id=thread-beds"],
    ["t3-requests", "/api/device/t3/requests"],
    ["memory-reviews", "/api/device/memory/reviews"],
  ];
  const bodies = new Map<string, unknown>();
  for (const [name, path] of routes) {
    assert.equal(companionRole(new URL(path, "https://coordinator.example").pathname, "GET"), "device", `${path} is a device GET route`);
    bodies.set(name, await send(path));
  }
  // The answer to a state read whose revision is still current.
  bodies.set("state-unchanged", await send(`/api/device/state?revision=${revision()}`));
  bodies.set("socket-reply", replyFrames());

  const render = renderer(), texts = new Map([...bodies].map(([name, body]) => [name, render(body)]));
  if (UPDATE) mkdirSync(FIXTURES, { recursive: true });
  const stale = existsSync(FIXTURES) ? readdirSync(FIXTURES).filter(file => file.endsWith(".json") && !texts.has(file.slice(0, -5))) : [];
  for (const [name, text] of texts) {
    const file = new URL(`${name}.json`, FIXTURES);
    if (UPDATE) { writeFileSync(file, text); continue; }
    // Actual: what the coordinator answers now. Expected: the committed file.
    assert.equal(text, existsSync(file) ? readFileSync(file, "utf8") : "(missing)", `The device API's answer for tests/fixtures/device-contract/${name}.json changed. ${UPDATE_HINT}`);
  }
  assert.deepEqual(stale, [], `No route writes these files in tests/fixtures/device-contract/; remove them. ${UPDATE_HINT}`);
});
