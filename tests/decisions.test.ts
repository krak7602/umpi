import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { Database } from "../src/worker/store.js";
import { DecisionUnavailable, Decisions, EffortTally, SPOKEN_EFFORT, chooseEffort, decisionTools, fitState, wasCorrection, type WorkersAi } from "../src/worker/decisions.js";

function database(t: TestContext): Database {
  const sqlite = new DatabaseSync(":memory:"); t.after(() => sqlite.close());
  return { all: <T extends object>(query: string, ...bindings: (string | number | null)[]) => sqlite.prepare(query).all(...bindings) as T[], transaction: <T>(run: () => T) => run() };
}
const QUESTIONS = {
  urgent: { type: "noul", instructions: "Is this urgent?" },
  team: { type: "choice", instructions: "Which team owns it?", criteria: { billing: "Payments and invoices", support: null } },
  severity: { type: "score", instructions: "How severe is it?", criteria: ["low", "medium", "high"] },
} as const;
const good = { urgent: { type: "noul", noul: 0.8 }, team: { type: "choice", choice: "billing", probabilities: { billing: 0.9, support: 0.1 }, confidence: 0.8 },
  severity: { type: "score", score: 1.4, legend: { 0: "low", 1: "medium", 2: "high" }, probabilities: { 0: 0.1, 1: 0.4, 2: 0.5 }, confidence: 0.4 } };

test("one call answers yes/no, choice and score questions, and usage is counted per caller and month", async t => {
  let now = Date.parse("2026-10-30T09:00:00Z");
  const calls: { model: string; input: Record<string, unknown> }[] = [];
  const ai: WorkersAi = { async run(model, input) { calls.push({ model, input: input as Record<string, unknown> }); return { answers: good, usage: { input_tokens: 1_000_000, output_tokens: 0 } }; } };
  const decisions = new Decisions(database(t), ai, () => 1_000, () => now);
  const answers = await decisions.ask("alerts", { text: "Card payment failed" }, QUESTIONS);
  assert.equal(answers.urgent, 0.8); assert.equal(answers.team.choice, "billing"); assert.equal(answers.severity.score, 1.4);
  assert.deepEqual(calls[0], { model: "@cf/cloudflare/clef-flash", input: { model: "clef-flash", state: { text: "Card payment failed" }, questions: QUESTIONS } });
  await decisions.ask("mail", "Another state", { urgent: QUESTIONS.urgent }, { model: "careful" });
  assert.equal(calls[1]!.model, "@cf/cloudflare/clef");
  assert.deepEqual(decisions.status(), { configured: true, month: "2026-10", spentUsd: 0.33, budgetUsd: 1,
    byPurpose: { alerts: { calls: 1, tokens: 1_000_000, failures: 0 }, mail: { calls: 1, tokens: 1_000_000, failures: 0 } }, lastUsedAt: "2026-10-30T09:00:00.000Z", lastError: null });
  now = Date.parse("2026-11-01T00:00:00Z");
  assert.equal((decisions.status() as { spentUsd: number }).spentUsd, 0, "the count restarts each month");
});

test("no binding, a used budget, a failed call, or a malformed answer is DecisionUnavailable for the caller's fallback", async t => {
  await assert.rejects(new Decisions(database(t), undefined, () => 1_000).ask("x", "s", { urgent: QUESTIONS.urgent }), DecisionUnavailable);
  let reply: unknown = { answers: good, usage: { input_tokens: 2_000_000, output_tokens: 0 } };
  const decisions = new Decisions(database(t), { async run() { if (reply instanceof Error) throw reply; return reply; } }, () => 100);
  await decisions.ask("x", "s", QUESTIONS);
  await assert.rejects(decisions.ask("x", "s", QUESTIONS), /budget is used/);
  const fresh = (r: unknown) => { reply = r; return new Decisions(database(t), { async run() { if (reply instanceof Error) throw reply; return reply; } }, () => 1_000); };
  for (const bad of [new Error("network"), { answers: { ...good, urgent: { type: "noul", noul: 1.2 } } }, { answers: { ...good, team: { ...good.team, choice: "sales" } } }, { answers: {} }]) {
    const d = fresh(bad);
    await assert.rejects(d.ask("x", "s", QUESTIONS), DecisionUnavailable);
    assert.equal((d.status() as { byPurpose: { x: { failures: number } } }).byPurpose.x.failures, 1);
  }
  await assert.rejects(fresh({ answers: good }).ask("x", "s", {}), /1 to 64 questions/);
});

test("Clairic extracts typed fields; a missing value is null with its confidence, and a missing field fails", async t => {
  const calls: { model: string; input: Record<string, unknown> }[] = [];
  let answers: Record<string, unknown> = { invoice: { type: "text", value: "INV-2291", confidence: 1, span: [8, 16] }, total: { type: "number", value: 1080, confidence: 0.9999 }, po: { type: "text", value: null, p_null: 1 } };
  const decisions = new Decisions(database(t), { async run(model, input) { calls.push({ model, input: input as Record<string, unknown> }); return { answers, truncated: false, usage: { input_tokens: 655, output_tokens: 0 } }; } }, () => 1_000);
  const fields = { invoice: { type: "text" }, total: { type: "number", decimals: 2 }, po: { type: "text", instructions: "Purchase order number" } } as const;
  assert.deepEqual(await decisions.extract("bills", "Invoice INV-2291 ... total $1,080.00", fields), { invoice: { value: "INV-2291", confidence: 1 }, total: { value: 1080, confidence: 0.9999 }, po: { value: null, confidence: 1 } });
  assert.deepEqual(calls[0], { model: "@cf/cloudflare/clairic", input: { model: "clairic", state: "Invoice INV-2291 ... total $1,080.00", fields } });
  answers = { invoice: answers.invoice! };
  await assert.rejects(decisions.extract("bills", "x", fields), DecisionUnavailable);
  await assert.rejects(decisions.extract("bills", "  ", fields), /needs text/);
});

test("Claude's decide and extract_fields tools run each item and report per-item results", async t => {
  const ai: WorkersAi = { async run(model, raw) {
    const input = raw as { state: string };
    if (input.state.includes("broken")) throw new Error("down");
    return model.endsWith("clairic") ? { answers: { amount: { type: "number", value: input.state.length, confidence: 0.9 } }, usage: { input_tokens: 10 } }
      : { answers: { invoice: { type: "noul", noul: input.state.includes("invoice") ? 0.9 : 0.1 } }, usage: { input_tokens: 10 } };
  } };
  const [decide, extract] = decisionTools(new Decisions(database(t), ai, () => 1_000));
  const run = async (tool: typeof decide, input: unknown) => JSON.parse(((await tool!.execute(input as never, {} as never, {} as never)) as { content: { text: string }[] }).content[0]!.text);
  assert.deepEqual(await run(decide, { items: [{ id: "a", text: "an invoice" }, { id: "b", text: "a note" }, { id: "c", text: "broken" }], questions: { invoice: { type: "noul", instructions: "Is it an invoice?" } } }),
    { answers: { a: { invoice: 0.9 }, b: { invoice: 0.1 }, c: { error: "The decision model call failed" } } });
  assert.deepEqual(await run(extract, { items: [{ id: "a", text: "12345" }], fields: { amount: { type: "number" } } }), { values: { a: { amount: { value: 5, confidence: 0.9 } } } });
  assert.match((await run(extract, { items: [{ id: "a", text: "x" }], fields: { names: { type: "list" } } })).error, /list field needs items/);
  const [offline] = decisionTools(new Decisions(database(t), undefined, () => 1_000));
  assert.match((await run(offline, { items: [{ id: "a", text: "x" }], questions: { q: { type: "noul", instructions: "?" } } })).error, /not configured/);
});

test("owner-message effort drops only on a confident quick or normal answer, and anything else keeps high", async t => {
  let pick = { choice: "quick", p: 0.8 }, seen: unknown;
  const ai: WorkersAi = { async run(_model, raw) { seen = (raw as { state: unknown }).state;
    return { answers: { effort: { type: "choice", choice: pick.choice, probabilities: { quick: 0.05, normal: 0.05, deep: 0.05, [pick.choice]: pick.p }, confidence: pick.p } }, usage: { input_tokens: 300 } }; } };
  const decisions = new Decisions(database(t), ai, () => 1_000);
  assert.equal(await chooseEffort(decisions, "thanks!", "Done: reminder set for 5 pm."), "low");
  assert.deepEqual(seen, { previousReply: "Done: reminder set for 5 pm.", message: "thanks!" }, "the previous reply gives a short answer its context");
  pick = { choice: "normal", p: 0.7 }; assert.equal(await chooseEffort(decisions, "what's on my calendar tomorrow?", undefined), "medium");
  pick = { choice: "quick", p: 0.4 }; assert.equal(await chooseEffort(decisions, "yes", "Shall I refactor the sync engine?"), "high", "an unsure answer keeps high");
  pick = { choice: "deep", p: 0.9 }; assert.equal(await chooseEffort(decisions, "plan my week", undefined), "high");
  pick = { choice: "quick", p: 0.4 }; assert.equal(await chooseEffort(decisions, "hmm", undefined, SPOKEN_EFFORT), "low", "a spoken turn that is unsure stays quick");
  pick = { choice: "deep", p: 0.9 }; assert.equal(await chooseEffort(decisions, "plan my week", undefined, SPOKEN_EFFORT), "high", "a confident deep answer still raises a spoken turn");
  assert.equal(await chooseEffort(new Decisions(database(t), undefined, () => 1_000), "hi", undefined), "high");
  assert.equal(await chooseEffort(new Decisions(database(t), { async run() { throw new Error("down"); } }, () => 1_000), "hi", undefined), "high");
  assert.equal(await chooseEffort(new Decisions(database(t), { async run() { throw new Error("down"); } }, () => 1_000), "hi", undefined, SPOKEN_EFFORT), "low", "a spoken turn does not wait for a failed decision");
  const slow: WorkersAi = { run: () => new Promise(resolve => setTimeout(() => resolve({}), 300)) };
  assert.equal(await chooseEffort(new Decisions(database(t), slow, () => 1_000), "hi", undefined, { timeoutMs: 20, fallback: "low" }), "low", "a late answer is not waited for");
});

test("a correction of the previous reply is counted against the effort that reply ran at", async t => {
  let score = 0.9, seen: unknown;
  const ai: WorkersAi = { async run(_model, raw) { seen = (raw as { state: unknown }).state; return { answers: { correction: { type: "noul", noul: score } }, usage: { input_tokens: 200 } }; } };
  const db = database(t), decisions = new Decisions(db, ai, () => Date.parse("2027-03-10T10:00:00Z"));
  assert.equal(await wasCorrection(decisions, "No, I said Thursday, not Tuesday.", "Booked for Tuesday."), true);
  assert.deepEqual(seen, { previousReply: "Booked for Tuesday.", message: "No, I said Thursday, not Tuesday." });
  score = 0.5; assert.equal(await wasCorrection(decisions, "And the week after?", "Booked for Thursday."), false, "an unsure answer is not a correction");
  assert.equal(await wasCorrection(new Decisions(database(t), undefined, () => 1_000), "No.", "Done."), undefined, "nothing is counted without the model");
  assert.equal(await wasCorrection(new Decisions(database(t), { async run() { throw new Error("down"); } }, () => 1_000), "No.", "Done."), undefined);
  const tally = new EffortTally(db, () => Date.parse("2027-03-10T10:00:00Z"));
  tally.turn("low"); tally.turn("low"); tally.turn("high");
  tally.followed("low", true); tally.followed("low", false); tally.followed("high", false);
  assert.deepEqual(tally.status(), [{ month: "2027-03", low: { turns: 2, checked: 2, corrected: 1 }, medium: { turns: 0, checked: 0, corrected: 0 }, high: { turns: 1, checked: 1, corrected: 0 } }]);
});

test("a typed turn waits at most 0.8 seconds for its effort, and a late answer keeps high", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const never: WorkersAi = { run: () => new Promise(() => undefined) };
  const typed = chooseEffort(new Decisions(database(t), never, () => 1_000), "thanks!", undefined);
  let settled: string | undefined;
  void typed.then(effort => { settled = effort; });
  t.mock.timers.tick(799);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(settled, undefined, "the decision is still awaited just under the limit");
  t.mock.timers.tick(1);
  assert.equal(await typed, "high");
  const spoken = chooseEffort(new Decisions(database(t), never, () => 1_000), "thanks!", undefined, SPOKEN_EFFORT);
  t.mock.timers.tick(700);
  assert.equal(await spoken, "low", "a spoken turn keeps its own limit and fallback");
});

test("a long text is cut so its JSON form fits the state limit, whatever it holds", async t => {
  for (const unit of ["a", "\"", "\n", "\u0001", "\u00e9", "\ud83c\udf3f"]) {
    const cut = fitState(unit.repeat(70_000));
    assert.ok(JSON.stringify(cut).length <= 60_000, `${JSON.stringify(unit)}: ${JSON.stringify(cut).length}`);
    assert.ok(JSON.stringify(cut).length > 50_000, "nearly the whole limit is used");
    assert.doesNotMatch(cut, /[\uD800-\uDBFF]$/, "no half of a surrogate pair at the end");
  }
  assert.equal(fitState("short"), "short");
  const sent: number[] = [];
  const decisions = new Decisions(database(t), { async run(_model, input) { sent.push(JSON.stringify((input as { state: unknown }).state).length); return { answers: { x: { value: null } } }; } }, () => 1_000);
  // Quotes double in JSON: before, a text cut to 60,000 characters was refused as too large.
  await decisions.ask("x", "\"".repeat(70_000), { urgent: QUESTIONS.urgent }).catch(() => undefined);
  await decisions.extract("x", "line\n".repeat(20_000), { x: { type: "text" } });
  assert.equal(sent.length, 2, "both calls reached the model");
  assert.ok(sent.every(size => size <= 60_000));
});

test("an effort answer that comes after the time limit is dropped without an unhandled rejection", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reject!: (error: unknown) => void;
  const decisions = new Decisions(database(t), { run: () => new Promise((_, no) => { reject = no; }) }, () => 1_000);
  const unhandled: unknown[] = [], listener = (error: unknown) => { unhandled.push(error); };
  process.on("unhandledRejection", listener); t.after(() => process.off("unhandledRejection", listener));
  const chosen = chooseEffort(decisions, "plan my week", undefined);
  t.mock.timers.tick(800);
  assert.equal(await chosen, "high", "a late answer keeps the fallback");
  reject(new Error("late failure"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

test("the decision budget resets at the start of the next month in UTC", t => {
  const decisions = new Decisions(database(t), { async run() { return {}; } }, () => 0, () => Date.parse("2026-12-15T10:00:00Z"));
  assert.equal(decisions.budgetUsed(), true);
  assert.equal(new Date(decisions.budgetResetsAt()).toISOString(), "2027-01-01T00:00:00.000Z");
});
