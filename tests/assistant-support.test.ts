import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { PublicOrigin, RECONCILE_ISSUE, reconcileIssue, resolveTimezone, watchNoteWrites } from "../src/worker/assistant-support.js";
import { PlanningStore } from "../src/worker/planning-store.js";
import { ProactiveStore } from "../src/worker/proactive-store.js";
import { SituationStore } from "../src/worker/situation-store.js";
import { Store, type Database } from "../src/worker/store.js";

// Parts of the Assistant Durable Object (index.ts) that tests can run without the Workers runtime.
function database(t: TestContext): { db: Database; writes: string[] } {
  const sqlite = new DatabaseSync(":memory:"); t.after(() => sqlite.close());
  const writes: string[] = [];
  return { writes, db: {
    all: <T extends object>(query: string, ...bindings: (string | number | null)[]) => { if (/^\s*(INSERT|UPDATE|DELETE)/i.test(query)) writes.push(query); return sqlite.prepare(query).all(...bindings) as T[]; },
    transaction: <T>(run: () => T) => run(),
  } };
}

test("an invalid UMPI_TIMEZONE is a configuration issue, and the stores start on UTC instead of throwing", t => {
  assert.deepEqual(resolveTimezone("Pacific/Auckland"), { timezone: "Pacific/Auckland" });
  assert.deepEqual(resolveTimezone(undefined), { timezone: "UTC" });
  assert.deepEqual(resolveTimezone(""), { timezone: "UTC" });
  const bad = resolveTimezone("Mars/Olympus_Mons");
  assert.equal(bad.timezone, "UTC");
  assert.match(bad.issue!, /Invalid UMPI_TIMEZONE/);
  const { db } = database(t), owner = new Store(db);
  // What the constructor did before: the raw value reached the store and threw.
  assert.throws(() => new ProactiveStore(owner, "Mars/Olympus_Mons"), RangeError);
  const proactive = new ProactiveStore(owner, bad.timezone);
  assert.doesNotThrow(() => { new PlanningStore(proactive, bad.timezone); new SituationStore(db, bad.timezone); });
});

test("the public origin is written only when it changes, and only an https one", t => {
  const { db, writes } = database(t);
  const origin = new PublicOrigin(db);
  assert.equal(origin.read(), undefined);
  assert.equal(origin.record("https://umpi.example.org/api/status"), true);
  const after = writes.length;
  for (let index = 0; index < 5; index++) assert.equal(origin.record(`https://umpi.example.org/api/device/state?n=${index}`), false);
  assert.equal(writes.length, after, "a repeated address writes nothing");
  assert.equal(origin.record("http://localhost:8787/api/status"), false, "a local http address is not Umpi's public one");
  assert.equal(origin.record("https://umpi.example.net/api/status"), true);
  assert.equal(new PublicOrigin(db).read(), "https://umpi.example.net", "the address survives a restart");
});

test("a reconciliation fault message is set while stages fail and cleared once they all run", () => {
  const failed = reconcileIssue(undefined, ["mail", "brief"]);
  assert.equal(failed, `${RECONCILE_ISSUE} mail, brief. Other work continued; a retry is scheduled. Protected status lists the faults.`);
  assert.equal(reconcileIssue(failed, []), undefined, "the stages recovered");
  assert.equal(reconcileIssue("The last model request failed. Rate limited.", []), "The last model request failed. Rate limited.", "another issue stays until its own cause clears");
});

test("every note write Umpi makes moves the widgets' stamp, even one that did not go through", async () => {
  let changes = 0;
  const client = {
    getSnapshot: async () => ({}) as never,
    applyNote: async () => ({ status: "synced" as const, revision: "r", checkedAt: "" }),
    editDay: async () => { throw new Error("vault offline"); },
  };
  const watched = watchNoteWrites(client, () => { changes++; });
  await watched.getSnapshot("2026-11-03");
  assert.equal(changes, 0, "a read changes nothing");
  await watched.applyNote({ intentId: "i", day: "2026-11-03", beforeRevision: "0".repeat(64), text: "- [ ] Water the ferns", expiresAt: "" });
  assert.equal(changes, 1);
  await assert.rejects(watched.editDay("2026-11-03", "run", () => ({}) as never), /vault offline/);
  assert.equal(changes, 2);
});
