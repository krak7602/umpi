import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import type { Capability } from "../src/shared/companion.js";
import { record } from "../src/shared/protocol.js";
import { ChatLog, hostnameForms, type ChatEntry } from "../src/worker/chat.js";
import { closeDeviceSockets, sendToActive } from "../src/worker/chat-socket-fanout.js";
import { ownerWroteUrl } from "../src/worker/web-search.js";
import { SpeechWordStore } from "../src/worker/speech-words.js";
import { SPOKEN_TURN_NOTE, cutOffNote, interruptedReply } from "../src/worker/speech-relay.js";
import { Store, type Database } from "../src/worker/store.js";
import { CompanionStore } from "../src/worker/companion-store.js";
import { companionRequest, type CompanionHttpContext } from "../src/worker/companion-http.js";
import { T3CodeStore } from "../src/worker/t3-code.js";
import { sendCompanionPush } from "../src/worker/companion-push.js";
import { authorize } from "../src/worker/transport.js";

const capabilities: Capability[] = [{ id: "notification.schedule", version: 1, status: "available" }];
const config = { UMPI_CONTROL_TOKEN: "control-".repeat(8), UMPI_EXECUTOR_TOKEN: "executor-".repeat(8) };

function fixture(t: TestContext) {
  const sqlite = new DatabaseSync(":memory:"); t.after(() => sqlite.close());
  let depth = 0;
  const db: Database = {
    all: <T extends object>(query: string, ...bindings: (string | number | null)[]) => sqlite.prepare(query).all(...bindings) as T[],
    transaction: <T>(run: () => T): T => {
      const name = `chat_${depth++}`; sqlite.exec(`SAVEPOINT ${name}`);
      try { const value = run(); sqlite.exec(`RELEASE ${name}`); return value; }
      catch (error) { sqlite.exec(`ROLLBACK TO ${name}; RELEASE ${name}`); throw error; }
      finally { depth--; }
    },
  };
  const owner = new Store(db); owner.setSession("control", "control-session"); owner.setSession("telegram", "telegram-session");
  const chat = new ChatLog(db); owner.chat = chat;
  const appended: ChatEntry[] = []; chat.appended = entry => { appended.push(entry); };
  const companion = new CompanionStore(owner);
  const interrupted: [string, boolean][] = [];
  const context: CompanionHttpContext = { companion, config, chat, speechWords: new SpeechWordStore(db), t3: new T3CodeStore(db), t3Requests: () => [], async memoryReviews() { return []; }, async decideMemory() { return { text: "" }; }, async t3Act() { return {}; }, async decideT3() { return { text: "" }; }, async cloud() { return {}; }, async wake() {}, async requireModel() {},
    async interrupt(operationId, heard) {
      interrupted.push([operationId, owner.interrupt(operationId, interruptedReply, heard)]);
      return owner.operation(operationId)?.ownerSource?.spoken ? cutOffNote(heard ?? "") : undefined;
    },
    async admitApp(id, deviceId, message) {
      companion.requireDevice(deviceId);
      return owner.admit(id, message.text || "[attachment]", "telegram", "telegram-session", { kind: message.images ? "app-image" : message.document ? "app-file" : message.voice ? "app-voice" : "app-text", ...(message.spoken ? { spoken: true as const } : {}),
        ...(message.context ? { note: message.context } : {}), ...(message.media ? { media: message.media } : {}),
        ...(message.document ? { file: { name: message.document.name, characters: message.document.text.length } } : {}) }, message.images, message.document);
    },
    async readFile(name, bytes) { return { name, text: new TextDecoder().decode(bytes), truncated: false }; },
    async press(seq, data) {
      const entry = chat.entry(seq);
      const result = owner.resolveTelegramCallback(data, { groupId: entry!.id.slice("umpi:".length) });
      chat.setButtons(seq, result.replyMarkup);
      return result;
    },
    async today(day) { return { day: day ?? "2026-11-03", text: null, revision: "none" }; },
    async setTask() { return { status: "synced" }; },
    async widget() { return { items: [], source: "default", updatedAt: "" }; },
    async setWidgetActions(value) { return { actions: value }; },
    };
  return { db, owner, chat, appended, companion, context, interrupted };
}
function pair(companion: CompanionStore) {
  const token = randomBytes(32).toString("base64url");
  companion.claimPairing({ code: companion.createPairing()!.code, token, deviceId: "phone-1", label: "Phone", capabilities });
  return token;
}
function request(path: string, token: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  return new Request(`https://coordinator.example${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

test("one conversation: Telegram and app messages are both in the history, and each reply stays where the owner wrote", t => {
  const f = fixture(t);
  const telegram = f.owner.admit("tg:1", "What's on today?", "telegram", "telegram-session", { kind: "telegram-text" });
  f.owner.settle(telegram.id, "**Two** meetings.");
  const app = f.owner.admit("app:1", "And tomorrow?", "telegram", "telegram-session", { kind: "app-text" });
  assert.equal(app.surface, "app"); assert.equal(app.sessionId, "telegram-session", "the app shares the Telegram conversation");
  assert.match(String(f.owner.modelContent(app)), /^Authenticated Umpi app owner-message context/);
  f.owner.settle(app.id, "Nothing yet.");
  const entries = f.chat.page().entries.map(entry => [entry.role, entry.surface, entry.kind, entry.text]);
  assert.deepEqual(entries, [["owner", "telegram", "text", "What's on today?"], ["umpi", "telegram", "reply", "**Two** meetings."],
    ["owner", "app", "text", "And tomorrow?"], ["umpi", "app", "reply", "Nothing yet."]], "the app shows the reply's Markdown, not Telegram's rendering");
  assert.deepEqual(f.owner.deliveries().map(delivery => delivery.groupId), [`answer:${telegram.id}`], "the app reply is not sent to Telegram");
  assert.equal(f.chat.nextPush()?.text, "Nothing yet.", "an app reply is announced on the phone");
  f.chat.finishPush(f.chat.nextPush()!.seq, "accepted");
  assert.equal(f.chat.nextPush(), undefined, "a Telegram reply is not announced on the phone");
  assert.equal(f.appended.length, 4, "every new entry wakes the app's socket");
  f.owner.admit("tg:2", "/status", "telegram", "telegram-session");
  assert.equal(f.chat.latest(), 4, "commands are Telegram's interface, not conversation");
});

test("Umpi's own messages notify through the app once chosen, and Telegram then delivers them silently", t => {
  const f = fixture(t);
  f.owner.enqueue("proactive:run-1", "telegram", "Your brief is ready.");
  f.owner.enqueue("mail-menu:1", "telegram", "Mail settings", { inline_keyboard: [[{ text: "Pause", callback_data: "mail:pause" }]] });
  assert.equal(f.owner.deliveries("proactive:run-1")[0]!.silent, undefined);
  assert.equal(f.chat.nextPush(), undefined, "by default Telegram notifies");
  assert.throws(() => f.chat.configure({ expectedVersion: 7, notify: "app" }));
  assert.deepEqual(f.chat.configure({ expectedVersion: 1, notify: "app" }), { notify: "app", version: 2 });
  f.owner.enqueue("reminder:r1:1", "telegram", "Reminder: stretch");
  f.owner.enqueue("approval:job-1:1", "telegram", "Approve this command?", { inline_keyboard: [[{ text: "Approve", callback_data: "job:approve" }]] });
  f.owner.enqueue("telegram-inbox-error:tg:9", "telegram", "The file could not be read.");
  assert.equal(f.owner.deliveries("reminder:r1:1")[0]!.silent, true);
  assert.equal(f.owner.deliveries("telegram-inbox-error:tg:9")[0]!.silent, undefined, "a reply in Telegram still sounds there");
  const entries = f.chat.page().entries;
  assert.deepEqual(entries.map(entry => entry.id), ["umpi:proactive:run-1", "umpi:reminder:r1:1", "umpi:approval:job-1:1", "umpi:telegram-inbox-error:tg:9"], "menus are left out");
  assert.deepEqual(entries[2]!.buttons, [[{ label: "Approve", data: "job:approve" }]]);
  const pushed: string[] = [];
  for (let next = f.chat.nextPush(); next; next = f.chat.nextPush()) { pushed.push(next.text); f.chat.finishPush(next.seq, "accepted"); }
  assert.deepEqual(pushed, ["Reminder: stretch", "Approve this command?"]);
  f.owner.enqueue("alert:x", "telegram", "Meeting in 10 minutes");
  const seq = f.chat.nextPush()!.seq;
  f.chat.finishPush(seq, "failed"); assert.equal(f.chat.nextPush()?.seq, seq, "a failed send is tried again");
  f.chat.finishPush(seq, "uncertain"); assert.equal(f.chat.nextPush(), undefined, "an uncertain send may have arrived, so it is not repeated");
});

test("the app reads history in pages, changes the notification setting, and sends text, images, and files", async t => {
  const f = fixture(t);
  const token = pair(f.companion);
  for (let index = 1; index <= 5; index++) f.owner.enqueue(`proactive:${index}`, "telegram", `Message ${index}`);
  const page = async (query: string) => record(await (await companionRequest(request(`/api/device/chat${query}`, token), f.context))!.json());
  const newest = await page("?limit=2");
  assert.deepEqual((newest.entries as ChatEntry[]).map(entry => entry.text), ["Message 4", "Message 5"]); assert.equal(newest.more, true); assert.equal(newest.latest, 5);
  assert.deepEqual(((await page("?before=4&limit=2")).entries as ChatEntry[]).map(entry => entry.seq), [2, 3]);
  assert.deepEqual(((await page("?after=3")).entries as ChatEntry[]).map(entry => entry.seq), [4, 5]);
  await assert.rejects(page("?before=x"));
  const settings = await companionRequest(request("/api/device/chat/settings", token, { expectedVersion: 1, notify: "app" }, "PUT"), f.context);
  assert.equal(record(await settings!.json()).notify, "app");
  const words = async (body?: unknown) => companionRequest(request("/api/device/speech-words", token, body, body === undefined ? "GET" : "PUT"), f.context);
  assert.deepEqual(await (await words())!.json(), { words: [], version: 1 }, "the list starts empty");
  assert.deepEqual(await (await words({ expectedVersion: 1, words: [" Home  Assistant ", "Figma", "figma"] }))!.json(), { words: ["Home Assistant", "Figma"], version: 2 });
  await assert.rejects(words({ expectedVersion: 1, words: ["Kubernetes"] }), /expected version 2/, "an edit of an older list is refused");
  await assert.rejects(words({ expectedVersion: 2, words: ["a\u0007b"] }), /control characters/);
  assert.deepEqual(record(await (await words())!.json()).words, ["Home Assistant", "Figma"]);

  const sent = await companionRequest(request("/api/device/messages", token, { id: "m1", text: "Hi from the phone" }), f.context);
  assert.equal(sent!.status, 202);
  const op = record(await sent!.json());
  assert.equal(op.surface, "app"); assert.equal(op.channel, "telegram");
  const again = await companionRequest(request("/api/device/messages", token, { id: "m1", text: "Hi from the phone" }), f.context);
  assert.equal(record(await again!.json()).id, op.id, "a resent message is admitted once");
  const file = await companionRequest(request("/api/device/messages", token, { id: "m2", file: { name: "plan.md", data: Buffer.from("Water the ferns once a day.").toString("base64") } }), f.context);
  assert.match(String(f.owner.modelContent(f.owner.operation(String(record(await file!.json()).id))!)), /<owner-file name="plan\.md">\nWater the ferns once a day\.\n<\/owner-file>$/);
  const video = await companionRequest(request("/api/device/messages", token, { id: "mv", text: "Look at this", images: [{ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64"), mimeType: "image/jpeg" }],
    context: "Video: 4 frames attached. Speech: water the plants.", media: { kind: "video", seconds: 4, count: 4 } }), f.context);
  const videoOp = f.owner.operation(String(record(await video!.json()).id))!;
  assert.match(JSON.stringify(f.owner.modelContent(videoOp)), /Look at this\\n\\nVideo: 4 frames attached\. Speech: water the plants\./, "the note reaches the model after the owner's words");
  assert.equal((String((f.owner.modelContent(videoOp) as { text: string }[])[0]!.text).match(/water the plants/g) ?? []).length, 1, "the note is not repeated in the header");
  const shown = f.chat.page().entries.at(-1)!;
  assert.equal(shown.text, "Look at this"); assert.deepEqual(shown.media, { kind: "video", seconds: 4, count: 4 });
  await companionRequest(request("/api/device/messages", token, { id: "m0", voice: true, text: "Remember to buy eggs" }), f.context);
  assert.equal(f.chat.page().entries.at(-1)!.kind, "voice", "a voice message is marked as one");
  const image = { data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64"), mimeType: "image/jpeg" };
  await companionRequest(request("/api/device/messages", token, { id: "m3", text: "What is this?", images: [image] }), f.context);
  const latest = (await page("?after=5")).entries as ChatEntry[];
  assert.deepEqual(latest.map(entry => [entry.surface, entry.kind, entry.text, entry.file ?? entry.images ?? null]),
    [["app", "text", "Hi from the phone", null], ["app", "file", "[attachment]", "plan.md"], ["app", "image", "Look at this", 1], ["app", "voice", "Remember to buy eggs", null], ["app", "image", "What is this?", 1]]);
  await assert.rejects(companionRequest(request("/api/device/messages", token, { id: "m4" }), f.context), /needs text, images, or a file/);
  await assert.rejects(companionRequest(request("/api/device/messages", token, { id: "m6", voice: true, text: "x", images: [image] }), f.context), /transcript only/);
  await assert.rejects(companionRequest(request("/api/device/messages", token, { id: "m5", file: { name: "x", data: "not base64!" } }), f.context), /base64/);
  await assert.rejects(companionRequest(request("/api/device/chat", "not-a-paired-token"), f.context));
  await assert.rejects(companionRequest(request("/api/device/chat/socket", token), f.context), /WebSocket/);
  const upgrade = (path: string, token?: string) => new Request(`https://coordinator.example${path}`, { headers: { upgrade: "websocket", ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  await authorize(upgrade("/api/device/chat/socket", token), config, "forward-device");
  await assert.rejects(authorize(upgrade("/api/device/chat/socket"), config, "forward-device"), /Unauthorized/, "the socket needs a device credential");
  await assert.rejects(authorize(upgrade("/api/device/chat/socket", config.UMPI_CONTROL_TOKEN), config, "forward-device"), /Unauthorized/);
  await assert.rejects(authorize(upgrade("/api/device/state", token), config, "forward-device"), /Not found/, "other upgrades are refused");
});

test("a chat message reaches the phone as an alert with its preview and position", async () => {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const push = { APNS_TEAM_ID: "TESTTEAM00", APNS_KEY_ID: "TESTKEY000", APNS_PRIVATE_KEY: keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString(), APNS_BUNDLE_ID: "com.example.umpi" };
  const sent: { headers: Headers; body: Record<string, unknown> }[] = [];
  const transport = (async (_url: string | URL, init?: RequestInit) => {
    sent.push({ headers: new Headers(init!.headers), body: JSON.parse(String(init!.body)) as Record<string, unknown> });
    return new Response(null, { status: 200, headers: { "apns-id": "123e4567-e89b-12d3-a456-426614174000" } });
  }) as typeof fetch;
  const result = await sendCompanionPush({ deviceId: "phone-1", apnsToken: "ab".repeat(32), apnsEnvironment: "sandbox" },
    { revision: 0, jobs: [], message: { body: "Your brief is ready.", seq: 42 } }, push, { fetch: transport });
  assert.equal(result.status, "accepted");
  assert.equal(sent[0]!.headers.get("apns-push-type"), "alert");
  assert.deepEqual(sent[0]!.body, { aps: { alert: { title: "Umpi", body: "Your brief is ready." }, sound: "default", "thread-id": "chat", "content-available": 1 }, chat: 42 });
});

test("a button pressed in the app answers the same approval as Telegram's, and the message's buttons change", async t => {
  const f = fixture(t);
  const token = pair(f.companion);
  f.owner.createJob({ jobId: "job-1", command: "printf safe", cwd: "/workspace", timeoutMs: 1_000, createdAt: new Date().toISOString() }, "telegram", "telegram-session");
  const card = f.chat.page().entries.find(entry => entry.id.startsWith("umpi:approval:job-1"))!;
  const approve = card.buttons!.flat().find(button => /approve/i.test(button.label))!;
  const pressed = await companionRequest(request("/api/device/chat/press", token, { seq: card.seq, data: approve.data }), f.context);
  assert.match(String(record(await pressed!.json()).text), /Approved/);
  assert.equal(f.owner.job("job-1")!.status, "queued");
  assert.ok(!f.chat.entry(card.seq)!.buttons?.flat().some(button => button.data === approve.data), "the used button is gone");
  f.owner.enqueue("approval:other:1", "telegram", "Other", { inline_keyboard: [[{ text: "Approve", callback_data: approve.data }]] });
  const other = f.chat.page().entries.at(-1)!;
  await assert.rejects(companionRequest(request("/api/device/chat/press", token, { seq: other.seq, data: approve.data }), f.context), /no longer available|does not belong/, "a button is bound to its own message");
  f.owner.enqueue("proactive:x", "telegram", "Mail", { inline_keyboard: [[{ text: "Draft", callback_data: "mail:draft:1" }]] });
  await assert.rejects(companionRequest(request("/api/device/chat/press", token, { seq: f.chat.latest(), data: "mail:draft:1" }), f.context), /no longer available/, "a button no record knows is refused");
});

test("Telegram's panels stay out of the chat, unless Telegram is turned off and the chat is the only place to show one", t => {
  const f = fixture(t);
  f.owner.enqueue("memory:view:first", "telegram", "Memory history");
  assert.ok(!f.chat.page().entries.some(entry => entry.id === "umpi:memory:view:first"));
  f.chat.telegramOff = true;
  f.owner.enqueue("memory:view:second", "telegram", "Memory history", { inline_keyboard: [[{ text: "Older", callback_data: "memory:older" }]] });
  const panel = f.chat.page().entries.find(entry => entry.id === "umpi:memory:view:second")!;
  assert.equal(panel.kind, "reply");
  assert.equal(panel.buttons![0]![0]!.label, "Older");
  assert.equal(f.db.all("SELECT seq FROM umpi_chat_push WHERE seq=?", panel.seq).length, 0, "a panel the owner opened is not announced");
});

test("a knock scheduled on the phone is the alert: the reminder message is silent, not pushed, and the phone answers it", async t => {
  const f = fixture(t);
  const token = pair(f.companion);
  f.chat.configure({ expectedVersion: 1, notify: "app" });
  const due = new Date(Date.now() + 60_000).toISOString();
  f.owner.createReminder("r1", "Stretch", due, "telegram");
  f.owner.createReminder("r2", "Water plants", due, "telegram");
  await companionRequest(request("/api/device/knocks", token, { scheduled: [{ id: "r1", version: 1 }] }), f.context);
  f.owner.fireReminders(Date.now() + 61_000);
  assert.equal(f.owner.deliveries("reminder:r1:1")[0]!.silent, true, "the knocked reminder is silent in Telegram");
  const pushed: string[] = [];
  for (let next = f.chat.nextPush(); next; next = f.chat.nextPush()) { pushed.push(next.text); f.chat.finishPush(next.seq, "accepted"); }
  assert.deepEqual(pushed, ["Reminder: Water plants"], "only the reminder the phone did not knock is pushed");
  const answer = async (id: string, body: unknown) => record(await (await companionRequest(request(`/api/device/reminders/${id}/answer`, token, body), f.context))!.json());
  assert.equal((await answer("r1", { version: 1, action: "done" })).answer && f.owner.reminder("r1")!.answer!.outcome, "done");
  const snoozed = await answer("r2", { version: 1, action: "snooze" });
  assert.equal(snoozed.status, "scheduled"); assert.equal(snoozed.version, 2);
  await assert.rejects(companionRequest(request("/api/device/reminders/r2/answer", token, { version: 1, action: "later" }), f.context), /changed after the knock/);
  f.owner.createReminder("r3", "Early", new Date(Date.now() + 30_000).toISOString(), "telegram");
  assert.equal((await answer("r3", { version: 1, action: "later" })).status, "fired", "a knock a few seconds early is answered and fires the reminder once");
  f.owner.fireReminders(Date.now() + 31_000);
  assert.equal(f.owner.deliveries("reminder:r3:1").length, 0, "no second message after the answer");
});

test("a test alert goes to the app only and is pushed", async t => {
  const f = fixture(t);
  const token = pair(f.companion);
  const sent = await companionRequest(request("/api/device/chat/test-alert", token, {}), f.context);
  const seq = Number(record(await sent!.json()).seq);
  assert.equal(f.chat.entry(seq)!.surface, "app");
  assert.equal(f.chat.nextPush()!.seq, seq);
  assert.equal(f.owner.deliveries().length, 0, "nothing goes to Telegram");
});

test("a reminder is a one-line title with optional details; older long reminders are split once", t => {
  const f = fixture(t);
  const due = new Date(Date.now() + 60_000).toISOString();
  assert.throws(() => f.owner.createReminder("r1", "Check library card\n- email\n- spam", due, "telegram"), /one line; put context, steps, or links in details/);
  assert.throws(() => f.owner.createReminder("r1", "x".repeat(121), due, "telegram"), /at most 120 characters/);
  const created = f.owner.createReminder("r1", "Check for the library card", due, "telegram", undefined, "- Check email, including spam.\n- If the desk asks, show a photo ID.");
  assert.equal(created.details, "- Check email, including spam.\n- If the desk asks, show a photo ID.");
  const kept = f.owner.updateReminder("r1", 1, "Check for the library card today", due);
  assert.equal(kept.details, created.details, "details are kept when not given");
  assert.equal(f.owner.updateReminder("r1", 2, "Check library card", due, undefined, null).details, undefined, "null clears details");
  f.owner.updateReminder("r1", 3, "Check library card", due, undefined, "Look in spam too.");
  f.owner.fireReminders(Date.now() + 61_000);
  assert.equal(f.owner.deliveries("reminder:r1:4")[0]!.text, "Reminder: Check library card\n\nLook in spam too.");
  // A reminder stored before this change is split when the store opens.
  const long = "Errands: check what you're waiting on (the library opens today)\n- Library card from the front desk\n- Parcel pickup code";
  f.db.all("INSERT INTO umpi_reminders VALUES (?,?,?,?)", "old", "scheduled", Date.parse(due), JSON.stringify({ id: "old", version: 1, text: long, dueAt: due, channel: "telegram", status: "scheduled", createdAt: due }));
  const reopened = new Store(f.db).reminder("old")!;
  assert.equal(reopened.text, "Errands: check what you're waiting on (the library opens today)");
  assert.equal(reopened.details, long);
});

test("voice mode: a spoken message tells Umpi it is heard aloud, and talking over a reply stops it without a failure", async t => {
  const f = fixture(t);
  const token = pair(f.companion);
  const send = async (body: object) => companionRequest(request("/api/device/messages", token, body), f.context);
  await assert.rejects(send({ id: "s0", text: "hi", spoken: true }), /spoken must be true, and only on a voice message/);
  await assert.rejects(send({ id: "s0", text: "hi", voice: true, interrupts: "message:telegram:app:x" }), /Only a spoken message interrupts/);
  await assert.rejects(send({ id: "s0", text: "hi", voice: true, spoken: true, interrupts: "not valid!" }), /Invalid interrupted operation/);
  await assert.rejects(send({ id: "s0", text: "hi", voice: true, spoken: true, heard: "x" }), /heard goes with interrupts/);
  assert.throws(() => f.owner.admit("x", "hi", "telegram", "telegram-session", { kind: "app-text", spoken: true }), /Only app voice messages are spoken/);

  const first = record(await (await send({ id: "s1", text: "What's the weather like?", voice: true, spoken: true }))!.json());
  const op = f.owner.operation(String(first.id))!;
  assert.equal(op.ownerSource?.spoken, true);
  assert.ok(String(f.owner.modelContent(op)).includes(SPOKEN_TURN_NOTE), "Umpi is told its reply is read aloud");
  assert.match(String(f.owner.modelContent(op)), /"spoken":true/);
  assert.equal(f.chat.page().entries.at(-1)?.kind, "voice", "the history shows a voice message");

  // Not yet sent to the model: talking over it ends it at once.
  const next = f.owner.operation(String(record(await (await send({ id: "s2", text: "Actually, never mind.", voice: true, spoken: true, interrupts: op.id }))!.json()).id))!;
  assert.ok(String(f.owner.modelContent(next)).includes("continues their previous message"), "Umpi is told the owner carried on before hearing any of its reply");
  assert.deepEqual(f.interrupted, [[op.id, false]]);
  assert.equal(f.owner.operation(op.id)?.status, "done");
  assert.equal(f.chat.page().entries.find(entry => entry.id === `umpi:answer:${op.id}`)?.text, "(Stopped when you started talking.)");

  // Running: it is marked so its stopped run is not a model failure; the caller stops it.
  const running = f.owner.operation(String(record(await (await send({ id: "s3", text: "Tell me a long story.", voice: true, spoken: true }))!.json()).id))!;
  f.owner.submitted(running.id);
  assert.equal(f.owner.interrupt(running.id, interruptedReply, "Once upon a time"), true);
  assert.deepEqual(f.owner.operation(running.id)?.interrupted, { heard: "Once upon a time" }, "what the phone read aloud is kept, not what was written ahead of it");
  f.owner.settle(running.id, interruptedReply(f.owner.operation(running.id)!.interrupted!.heard!));
  // Already finished but still being read aloud: left as it is, and the next message says how much was heard.
  const after = f.owner.operation(String(record(await (await send({ id: "s4", text: "Wait, which one?", voice: true, spoken: true, interrupts: running.id, heard: "Once upon a time" }))!.json()).id))!;
  assert.match(String(f.owner.modelContent(after)), /heard only this much of it: «Once upon a time»/);
  assert.equal(f.owner.interrupt(running.id, interruptedReply), false, "a finished reply is left alone");
  // What a spoken reply showed stays in the chat as ordinary text.
  const shown = f.owner.operation(String(record(await (await send({ id: "s5", text: "Compare the two plans.", voice: true, spoken: true }))!.json()).id))!;
  f.owner.settle(shown.id, "Plan B is cheaper; the numbers are in the chat.\n<chat>\n| Plan | Cost |\n|---|---|\n| B | 10 |\n</chat>");
  assert.equal(f.chat.page({ limit: 100 }).entries.find(entry => entry.id === `umpi:answer:${shown.id}`)?.text, "Plan B is cheaper; the numbers are in the chat.\n\n| Plan | Cost |\n|---|---|\n| B | 10 |");
  const typed = f.owner.admit("t1", "typed", "telegram", "telegram-session", { kind: "app-text" });
  assert.equal(f.owner.interrupt(typed.id, interruptedReply), false, "only spoken replies are interrupted");
});

test("Telegram turned off: the app carries alerts, the webhook is refused, and a paired phone pairs the next device", async t => {
  const f = fixture(t);
  const token = pair(f.companion);
  f.chat.telegramOff = true;
  assert.equal(f.chat.settings().notify, "app", "alerts come through the app whatever was chosen");
  assert.throws(() => f.chat.configure({ expectedVersion: 1, notify: "telegram" }), /Telegram is turned off/);
  f.owner.enqueue("reminder:r9:1", "telegram", "Reminder: call the bank");
  assert.equal(f.chat.nextPush()?.text, "Reminder: call the bank", "Umpi's own messages are announced in the app");

  const webhook = new Request("https://coordinator.example/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "secret-".repeat(5) } });
  const telegram = { ...config, UMPI_TELEGRAM: "off", TELEGRAM_BOT_TOKEN: "1:x", TELEGRAM_WEBHOOK_SECRET: "secret-".repeat(5), TELEGRAM_OWNER_ID: "1", TELEGRAM_CHAT_ID: "1" };
  await assert.rejects(authorize(webhook, telegram, "forward-device"), /Telegram is turned off/);

  const created = await companionRequest(request("/api/device/pairings", token, {}), f.context);
  assert.equal(created!.status, 201);
  const { code } = record(await created!.json()) as { code: string };
  const claimed = f.companion.claimPairing({ code, token: randomBytes(32).toString("base64url"), deviceId: "mac-1", label: "Mac", capabilities });
  assert.equal(claimed.deviceId, "mac-1", "the code pairs the next device");
});

test("only the owner's own messages count as what the owner wrote", t => {
  const f = fixture(t);
  f.owner.admit("m1", "Read example.org/docs/setup for me", "telegram", "telegram-session", { kind: "app-text" });
  f.owner.enqueue("answer:m1", "telegram", "I found EXAMPLE.org/pricing as well.");
  assert.deepEqual(f.chat.ownerTexts("Example.org"), ["Read example.org/docs/setup for me"]);
  assert.deepEqual(f.chat.ownerTexts("pricing"), [], "a link only Umpi wrote is not the owner's");
  assert.deepEqual(f.chat.ownerTexts(""), []);
});

test("two test alerts in the same millisecond are two entries", t => {
  const f = fixture(t);
  const chat = new ChatLog(f.db, () => Date.parse("2026-11-03T09:00:00Z"));
  const first = chat.testAlert(), second = chat.testAlert();
  assert.notEqual(first.seq, second.seq);
  assert.equal(chat.nextPush()!.seq, first.seq);
});

test("Umpi's own messages that hold the words do not use up the owner-text limit", t => {
  const f = fixture(t);
  f.owner.admit("tg:1", "The ferry list is at https://ferries.example/coast", "telegram", "telegram-session", { kind: "telegram-text" });
  for (let index = 0; index < 30; index++) f.owner.enqueue(`proactive:${index}`, "telegram", `Reminder ${index}: check https://ferries.example/coast`);
  assert.deepEqual(f.chat.ownerTexts("ferries.example", 5), ["The ferry list is at https://ferries.example/coast"]);
  assert.deepEqual(f.chat.ownerTexts(["absent.example", "ferries.example"], 5).length, 1, "any of several forms matches");
});

test("an international host the owner typed in Unicode is found by its Punycode form", t => {
  const f = fixture(t);
  f.owner.admit("tg:1", "Order from https://bücher.example/list today", "telegram", "telegram-session", { kind: "telegram-text" });
  const url = "https://xn--bcher-kva.example/list";
  assert.deepEqual(hostnameForms(new URL(url).hostname), ["xn--bcher-kva.example", "bücher.example"]);
  assert.deepEqual(f.chat.ownerTexts(new URL(url).hostname), [], "the parser's form is not what the owner typed");
  assert.equal(ownerWroteUrl(f.chat.ownerTexts(hostnameForms(new URL(url).hostname)), url), true);
  assert.deepEqual(hostnameForms("xn--zz.example"), ["xn--zz.example"], "a label that does not decode is searched as it is");
});

class FakeSocket {
  sent: string[] = []; closed?: [number, string];
  constructor(private readonly deviceId: string) {}
  deserializeAttachment() { return { kind: "umpi-chat", deviceId: this.deviceId }; }
  send(text: string) { if (this.closed) throw new Error("closed"); this.sent.push(text); }
  close(code: number, reason: string) { this.closed = [code, reason]; }
}
// ChatSocket's `changed` and `broadcast` both send through `sendToActive`; the Workers lifecycle it adds is not loadable here.
test("a revoked device's chat socket is closed by a reply frame as well as by a chat change, and signing out closes it at once", () => {
  const phone = new FakeSocket("phone-1"), tablet = new FakeSocket("tablet-1"), revoked = new Set<string>();
  const active = (id: string) => !revoked.has(id), open = [phone, tablet];
  assert.equal(sendToActive(open, active, JSON.stringify({ type: "reply", text: "Hel" })), 2);
  revoked.add("tablet-1");
  assert.equal(sendToActive(open, active, JSON.stringify({ type: "reply", text: "Hello" })), 1);
  assert.deepEqual(tablet.closed, [1008, "revoked"], "the revoked device hears nothing more of the reply");
  assert.equal(tablet.sent.length, 1);
  assert.equal(closeDeviceSockets(open, "phone-1", "signed out"), 1);
  assert.deepEqual(phone.closed, [1008, "signed out"]);
  assert.equal(closeDeviceSockets([{ send() {}, close() {}, deserializeAttachment: () => ({ kind: "other" }) }], "phone-1", "x"), 0, "another capability's socket is left alone");
});

test("signing out or revoking a device closes its open chat sockets", async t => {
  const f = fixture(t);
  const closed: string[] = [];
  const context = { ...f.context, closeDevice: (id: string) => { closed.push(id); } };
  const token = pair(f.companion);
  assert.equal((await companionRequest(request("/api/device/session", token, undefined, "DELETE"), context))!.status, 200);
  assert.deepEqual(closed, ["phone-1"]);
  await assert.rejects(companionRequest(request("/api/device/chat", token), context), /invalid or revoked/);
  const second = randomBytes(32).toString("base64url");
  f.companion.claimPairing({ code: f.companion.createPairing()!.code, token: second, deviceId: "phone-2", label: "Phone", capabilities });
  assert.equal((await companionRequest(request("/api/companion/devices/phone-2", config.UMPI_CONTROL_TOKEN, undefined, "DELETE"), context))!.status, 200);
  assert.deepEqual(closed, ["phone-1", "phone-2"]);
});

test("a choice answered in the app, or by an app button on a message Telegram also showed, is replied to in the app", async t => {
  const f = fixture(t);
  const token = pair(f.companion);
  f.owner.createChoice("trip", "Which train?", ["Early", "Late"], "telegram", "telegram-session");
  const answered = await companionRequest(request("/api/device/choices/trip/answer", token, { answer: "Early" }), f.context);
  assert.equal(answered!.status, 202);
  const op = f.owner.operation(String(record(await answered!.json()).id))!;
  assert.equal(op.surface, "app", "the reply stays in the app");
  f.owner.settle(op.id, "The early train it is.");
  assert.equal(f.owner.deliveries(`answer:${op.id}`).length, 0, "nothing is sent to Telegram");
  // A button on a message that reached Telegram: the app press names the Telegram message, and still answers in the app.
  f.owner.createChoice("seat", "Which seat?", ["Window", "Aisle"], "telegram", "telegram-session");
  const delivery = f.owner.readyDeliveries().find(item => item.groupId === "choice:seat")!;
  f.owner.beginDelivery(delivery.id); f.owner.finishDelivery(delivery.id, "sent", undefined, 41);
  const window = f.owner.delivery(delivery.id)!.replyMarkup!.inline_keyboard[0]![0]!.callback_data;
  const pressed = f.owner.resolveTelegramCallback(window, 41, "app");
  assert.equal(f.owner.operation(pressed.operationId!)!.surface, "app");
  // The same kind of press in Telegram is answered in Telegram.
  f.owner.createChoice("bag", "Which bag?", ["Small", "Large"], "telegram", "telegram-session");
  const bag = f.owner.readyDeliveries().find(item => item.groupId === "choice:bag")!;
  f.owner.beginDelivery(bag.id); f.owner.finishDelivery(bag.id, "sent", undefined, 42);
  const small = f.owner.delivery(bag.id)!.replyMarkup!.inline_keyboard[0]![0]!.callback_data;
  assert.equal(f.owner.operation(f.owner.resolveTelegramCallback(small, 42).operationId!)!.surface, undefined);
});

test("app images are checked for type and for their combined size before they are admitted", async t => {
  const f = fixture(t);
  const token = pair(f.companion);
  const image = (characters: number, mimeType = "image/png") => ({ data: "A".repeat(characters), mimeType });
  await assert.rejects(companionRequest(request("/api/device/messages", token, { id: "i1", text: "Look", images: [image(8, "image/svg+xml")] }), f.context), /Images must be image\/jpeg/);
  await assert.rejects(companionRequest(request("/api/device/messages", token, { id: "i2", text: "Look", images: [image(500_000), image(500_000), image(500_000)] }), f.context), /images together are larger/);
  const ok = await companionRequest(request("/api/device/messages", token, { id: "i3", text: "Look", images: [image(400_000), image(400_000)] }), f.context);
  assert.equal(ok!.status, 202);
});

test("a device token cannot be the browser synchronizer's token either, and only a checked request reports itself", async t => {
  const f = fixture(t);
  const sync = randomBytes(32).toString("base64url"), seen: string[] = [];
  const context = { ...f.context, config: { ...config, UMPI_BROWSER_SYNC_TOKEN: sync }, authenticated: () => { seen.push("checked"); } };
  const claim = (token: string) => companionRequest(new Request("https://coordinator.example/api/device/pair", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: f.companion.createPairing()!.code, token, deviceId: "phone-9", label: "Phone", capabilities }) }), context);
  await assert.rejects(claim(sync), /independently generated/);
  assert.deepEqual(seen, [], "a pairing claim carries no credential");
  await assert.rejects(companionRequest(request("/api/device/chat", "wrong-token-".repeat(4)), context));
  assert.deepEqual(seen, [], "a refused credential is not reported");
  const token = pair(f.companion);
  await companionRequest(request("/api/device/chat", token), context);
  assert.deepEqual(seen, ["checked"]);
});
