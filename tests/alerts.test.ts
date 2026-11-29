import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { AlertRuntime, AlertStore } from "../src/worker/alerts.js";
import { ProactiveStore } from "../src/worker/proactive-store.js";
import { SituationStore } from "../src/worker/situation-store.js";
import { Store, type Database } from "../src/worker/store.js";
import { authorize } from "../src/worker/transport.js";

// 2027-04-15 11:30 in Asia/Kolkata.
const NOW = Date.parse("2027-04-15T06:00:00Z");
const TZ = "Asia/Kolkata";
const source = { account: "primary", threadId: "t", webUrl: "https://mail.google.com/x", receivedAt: "2027-04-15T05:00:00Z" };

function fixture(t: TestContext, timezone = TZ, start = NOW) {
  const sqlite = new DatabaseSync(":memory:"); let depth = 0;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const db: Database = {
    all: <T extends object>(query: string, ...bindings: (string | number | null)[]) => sqlite.prepare(query).all(...bindings) as T[],
    transaction<T>(run: () => T): T {
      const name = `a_${depth++}`; sqlite.exec(`SAVEPOINT ${name}`);
      try { const value = run(); sqlite.exec(`RELEASE ${name}`); return value; }
      catch (error) { sqlite.exec(`ROLLBACK TO ${name}; RELEASE ${name}`); throw error; }
      finally { depth--; }
    },
  };
  const owner = new Store(db); owner.setSession("telegram", "owner"); owner.registerBackgroundSession("background", "telegram");
  const proactive = new ProactiveStore(owner, timezone); proactive.configure({ expectedVersion: 1, enabled: true, quietHours: null }, start);
  const situation = new SituationStore(db, timezone), store = new AlertStore(db);
  // Calendar polling is exercised through the cache; no provider credentials in tests.
  store.writeMeta({ lastCalendarPoll: start, calendarIssue: null });
  const alerts = new AlertRuntime(store, situation, proactive, () => undefined, id => id === "mail-follow-through");
  const sent = () => owner.deliveries().filter(delivery => delivery.groupId.startsWith("alert:")).sort((a, b) => a.id.localeCompare(b.id)).map(delivery => delivery.text);
  return { owner, proactive, situation, store, alerts, sent, time(now: number) { t.mock.timers.setTime(now); } };
}

test("due-soon nudges fire once at their local lead time and respect owner corrections", async t => {
  const f = fixture(t);
  f.store.configure({ expectedVersion: 1, calendarLeadMinutes: 0 });
  // Due on Apr 17 (date only): nudge at 09:00 local on Apr 16.
  const bill = f.situation.observe({ kind: "bill", key: "power april", title: "Electricity bill", state: "due", amount: { value: 1240, currency: "INR" }, dueAt: "2027-04-17T00:00:00+05:30" }, source, NOW);
  f.situation.observe({ kind: "subscription", key: "video plus", title: "Video Plus", state: "active", amount: { value: 699, currency: "INR" }, dueAt: "2027-04-17T00:00:00+05:30" }, source, NOW);
  f.situation.observe({ kind: "job", key: "acme backend", title: "Backend Engineer at Acme", state: "interview", detail: "Video call with the team", dueAt: "2027-04-15T15:00:00+05:30" }, source, NOW);
  f.situation.observe({ kind: "order", key: "shop 403-1", title: "Headphones", state: "out_for_delivery", counterparty: "Bookshop" }, source, NOW);
  await f.alerts.drive(NOW);
  // The subscription's 09:00 nudge two days ahead already passed this morning, so it goes now.
  assert.deepEqual(f.sent().sort(), ["Out for delivery today: Headphones from Bookshop.", "Video Plus renews in 2 days (₹699). Keep it, or cancel before then."]);
  assert.equal(f.alerts.nextDue(NOW), Date.parse("2027-04-15T08:30:00Z"), "the interview nudge is next, one hour before 15:00 local");
  f.time(Date.parse("2027-04-15T08:30:00Z")); await f.alerts.drive(Date.now());
  assert.ok(f.sent().some(text => /^In 1 hour \(3:00 pm\): Backend Engineer at Acme\. Video call with the team\.$/i.test(text)));
  assert.equal(f.sent().length, 3);
  f.situation.correct({ id: bill.id, expectedVersion: bill.version, state: "paid" });
  f.time(Date.parse("2027-04-16T03:30:00Z")); await f.alerts.drive(Date.now());
  assert.equal(f.sent().length, 3, "a paid bill does not nudge");
  await f.alerts.drive(Date.now());
  assert.equal(f.sent().length, 3, "nothing repeats");
});

test("calendar heads-ups use the cached schedule and skip events outside the lead window", async t => {
  const f = fixture(t);
  f.store.replaceEvents([
    { key: "a", title: "Standup", start: "2027-04-15T06:10:00.000Z", end: "2027-04-15T06:25:00.000Z", tentative: false },
    { key: "b", title: "1:1", start: "2027-04-15T09:00:00.000Z", end: "2027-04-15T09:30:00.000Z", tentative: true },
  ], NOW);
  await f.alerts.drive(NOW);
  assert.deepEqual(f.sent(), ["at 11:40 am: Standup (in 10 min)."]);
  assert.equal(f.alerts.nextDue(NOW), NOW + 20 * 60_000, "the calendar cache is refreshed on its 20-minute cadence");
  f.time(Date.parse("2027-04-15T08:45:00Z")); f.store.writeMeta({ lastCalendarPoll: Date.now(), calendarIssue: null });
  await f.alerts.drive(Date.now());
  assert.ok(f.sent().includes("Tentative, at 2:30 pm: 1:1 (in 15 min).")); assert.equal(f.sent().length, 2);
  const settings = f.store.configure({ expectedVersion: 1, calendarLeadMinutes: 0 });
  assert.equal(settings.calendarLeadMinutes, 0);
});

test("a commitment that stopped moving gets one review per version, and system-owned work is excluded", async t => {
  const f = fixture(t);
  f.proactive.createCommitment({ id: "learn-dsa", purpose: "Finish the graph problems set", source: "Owner request", nextAction: "Check progress", blocker: null, status: "active", nextReviewAt: null, jobId: null, allowNotify: true }, "telegram", "owner", NOW);
  f.proactive.createCommitment({ id: "mail-follow-through", purpose: "Mail", source: "System", nextAction: "x", blocker: null, status: "active", nextReviewAt: null, jobId: null, allowNotify: true }, "telegram", "owner", NOW);
  await f.alerts.drive(NOW);
  assert.equal(f.store.sent("stalled:learn-dsa:v1"), false);
  f.time(NOW + 2 * 86_400_000 + 1); await f.alerts.drive(Date.now());
  assert.equal(f.store.sent("stalled:learn-dsa:v1"), true);
  assert.equal(f.store.sent("stalled:mail-follow-through:v1"), false);
  f.proactive.drive(Date.now(), false, { telegram: "background" });
  assert.equal(f.proactive.runForSession("background")?.commitmentId, "learn-dsa");
});

test("nextDue never re-arms at or before now right after drive, across quiet hours and live wakeups", async t => {
  const f = fixture(t);
  f.proactive.configure({ expectedVersion: f.proactive.settings().version, enabled: true, quietHours: { start: "22:00", end: "07:00" } }, NOW);
  // A timed job at 07:30 local nudges at 06:30, inside quiet hours: it waits for 07:00.
  f.situation.observe({ kind: "job", key: "early interview", title: "Interview at Example Labs", state: "interview", dueAt: "2027-04-16T07:30:00+05:30" }, source, NOW);
  f.situation.observe({ kind: "bill", key: "water april", title: "Water bill", state: "due", amount: { value: 310, currency: "INR" }, dueAt: "2027-04-18T00:00:00+05:30" }, source, NOW);
  f.situation.observe({ kind: "order", key: "shop 77", title: "Desk lamp", state: "out_for_delivery", counterparty: "Lamp Store" }, source, NOW);
  f.store.replaceEvents([
    { key: "late", title: "Late call", start: "2027-04-15T17:00:00.000Z", end: "2027-04-15T17:30:00.000Z", tentative: false },
    { key: "morning", title: "Morning sync", start: "2027-04-16T04:00:00.000Z", end: "2027-04-16T04:30:00.000Z", tentative: false },
  ], NOW);
  // A stalled commitment that already has a live wakeup is not reviewed again, and must not pin the alarm to now.
  f.proactive.createCommitment({ id: "garden-plan", purpose: "Plan the balcony garden", source: "Owner request", nextAction: "Pick seeds", blocker: null, status: "active", nextReviewAt: null, jobId: null, allowNotify: true }, "telegram", "owner", NOW);
  f.proactive.scheduleWakeup({ id: "garden-wake", commitmentId: "garden-plan", purpose: "Check seed order", dueAt: new Date(NOW + 6 * 86_400_000).toISOString(), expiresAt: new Date(NOW + 7 * 86_400_000).toISOString(), repeatEveryMinutes: null }, NOW);
  for (let now = NOW; now < NOW + 4 * 86_400_000; now += 7 * 60_000) {
    f.time(now);
    await f.alerts.drive(now);
    const next = f.alerts.nextDue(now);
    assert.ok(next === undefined || next > now, `nextDue(${new Date(now).toISOString()}) returned ${next === undefined ? "undefined" : new Date(next).toISOString()}`);
  }
  assert.ok(f.sent().includes("In 1 hour (7:30 am): Interview at Example Labs."), "the quiet-hours nudge went out after quiet hours");
  assert.equal(f.owner.deliveries().find(delivery => delivery.text.startsWith("In 1 hour"))?.createdAt, "2027-04-16T01:36:00.000Z", "the first 7-minute check after 07:00 local");
  assert.equal(f.store.sent("stalled:garden-plan:v1"), false);
});

test("a quiet-hours nudge is scheduled for the end of quiet hours", async t => {
  const f = fixture(t, TZ, Date.parse("2027-04-16T01:05:00Z"));
  const now = Date.parse("2027-04-16T01:05:00Z"); // 06:35 local
  f.store.configure({ expectedVersion: 1, calendarLeadMinutes: 0 });
  f.proactive.configure({ expectedVersion: f.proactive.settings().version, enabled: true, quietHours: { start: "22:00", end: "07:00" } }, now);
  f.situation.observe({ kind: "job", key: "early interview", title: "Interview at Example Labs", state: "interview", dueAt: "2027-04-16T07:30:00+05:30" }, source, now);
  await f.alerts.drive(now);
  assert.deepEqual(f.sent(), []);
  assert.equal(f.alerts.nextDue(now), Date.parse("2027-04-16T01:30:00Z"), "07:00 local, not the past nudge time");
});

test("local nudge times keep their wall time across a DST change", async t => {
  const start = Date.parse("2027-03-12T15:00:00Z"), zone = "America/New_York";
  const f = fixture(t, zone, start);
  f.store.configure({ expectedVersion: 1, calendarLeadMinutes: 0 });
  // Due Mar 15 (date only): the nudge is 09:00 local on Mar 14, the first day of daylight time.
  f.situation.observe({ kind: "bill", key: "phone march", title: "Phone bill", state: "due", amount: { value: 40, currency: "USD" }, dueAt: "2027-03-15T00:00:00-04:00" }, { ...source, receivedAt: "2027-03-12T14:00:00Z" }, start);
  assert.equal(f.alerts.nextDue(start), Date.parse("2027-03-14T13:00:00Z"));
});

test("a private event on a shared calendar does not stop calendar updates for the day", async t => {
  const f = fixture(t);
  const credentials = JSON.stringify({ clientId: "synthetic-client", clientSecret: "synthetic-secret", refreshToken: "synthetic-refresh" });
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "synthetic-access" });
    if (url.pathname.endsWith("calendarList")) return Response.json({ items: [{ id: "synthetic-primary", primary: true, accessRole: "owner" }, { id: "synthetic-shared", selected: true, accessRole: "reader" }] });
    if (url.pathname.includes("synthetic-shared")) return Response.json({ accessRole: "reader", items: [
      { id: "synthetic-hidden", status: "confirmed", visibility: "private", start: { dateTime: "2027-04-15T10:00:00Z" }, end: { dateTime: "2027-04-15T11:00:00Z" } }] });
    return Response.json({ items: [{ id: "synthetic-review", summary: "Design review", status: "confirmed", start: { dateTime: "2027-04-15T08:00:00Z" }, end: { dateTime: "2027-04-15T08:30:00Z" } }] });
  });
  const seen: string[][] = [];
  f.store.writeMeta({ lastCalendarPoll: null, calendarIssue: null });
  const alerts = new AlertRuntime(f.store, f.situation, f.proactive, () => credentials, () => false, events => { seen.push(events.map(event => event.title)); });
  await alerts.drive(NOW);
  assert.deepEqual(seen, [["Design review", "Busy (details unavailable)"]]);
  assert.equal(f.store.meta().calendarIssue, null);
  assert.equal(f.store.events(NOW).length, 2);
});

test("alert routes are owner-only and exact-method", async () => {
  const env = { UMPI_CONTROL_TOKEN: "c".repeat(32), UMPI_EXECUTOR_TOKEN: "e".repeat(32) };
  for (const [method, path] of [["GET", "/api/alerts"], ["PUT", "/api/alerts/settings"]]) {
    await authorize(new Request(`https://example.test${path}`, { method, headers: { authorization: `Bearer ${env.UMPI_CONTROL_TOKEN}` } }), env);
    await assert.rejects(authorize(new Request(`https://example.test${path}`, { method, headers: { authorization: `Bearer ${env.UMPI_EXECUTOR_TOKEN}` } }), env), { status: 401 });
  }
  await assert.rejects(authorize(new Request("https://example.test/api/alerts/settings", { method: "POST", headers: { authorization: `Bearer ${env.UMPI_CONTROL_TOKEN}` } }), env), { status: 404 });
});
