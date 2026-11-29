import { VaultAgent } from "@obsy/agent";
import { webEnvironment } from "@obsy/core";
import { R2Storage, type R2BucketLike } from "@obsy/storage-r2";
import { shiftPlanningDay } from "../shared/daily-planning.js";
import {
  MAX_NOTE_BYTES, parseVaultApply, parseVaultScope, vaultDayPath, vaultNoteRevision,
  type VaultPlanningApply, type VaultPlanningResult, type VaultPlanningScope, type VaultPlanningSnapshot,
} from "../shared/vault-planning.js";
import type { NoteLineResult } from "../shared/note-edit.js";
import type { VaultPlanningClient } from "./planning-runtime.js";

const MAX_INPUT_BYTES = 1024 * 1024;
export const OBSY_ACTOR = "umpi";

/** The vault library's own error for state that does not fit together. The class is matched by name: the packages may each carry a copy. */
const outOfStep = (error: unknown) => error instanceof Error && error.constructor.name === "ProtocolError";

/**
 * Runs `run` with the reader `get` returns. If the reader is out of step with the log, `reset` drops it and `run` goes
 * once more with the reader `get` then returns. Any other error, and a second failure, are thrown.
 */
export async function withFreshReader<Reader, T>(get: () => Reader, reset: () => void, run: (reader: Reader) => Promise<T>): Promise<T> {
  try { return await run(get()); }
  catch (error) {
    if (!outOfStep(error)) throw error;
    reset();
    return run(get());
  }
}

/**
 * Daily-note reads and writes on an obsy vault through an R2 binding. The bucket's log orders every change,
 * so a write is a compare-and-swap against the revision that planning read. Devices merge umpi's commit
 * into an open note, so umpi does not wait for presence. The binding needs no device key.
 */
export class ObsyVaultClient implements VaultPlanningClient {
  private readonly storage: R2Storage;
  private readonly scope: VaultPlanningScope;
  constructor(bucket: R2BucketLike, prefix: string, scope: VaultPlanningScope) {
    this.storage = new R2Storage(bucket, { prefix });
    this.scope = parseVaultScope(scope);
  }
  private agent(run?: string): VaultAgent {
    return new VaultAgent({ storage: this.storage, env: webEnvironment(), actor: { id: OBSY_ACTOR, ...(run ? { run } : {}) }, presence: { mode: "ignore" } });
  }
  /**
   * One reader kept for the life of the coordinator. A new reader rebuilds the vault's state from the latest checkpoint
   * and every commit since, one storage read each; a kept one only catches up on commits made since its last read.
   */
  #reader?: VaultAgent;
  private reading(): VaultAgent { return this.#reader ??= this.agent(); }
  /**
   * Runs a read with the kept reader. When the vault library reports that the reader is out of step with the log (a
   * `ProtocolError`, such as a log entry it expects and does not find while another device commits or after the log
   * was checkpointed), the reader is dropped and the read runs once more with a new one, which rebuilds from the
   * latest checkpoint. A second failure is thrown.
   */
  private read<T>(run: (agent: VaultAgent) => Promise<T>): Promise<T> {
    return withFreshReader(() => this.reading(), () => { this.#reader = undefined; }, run);
  }

  async getSnapshot(day: string): Promise<VaultPlanningSnapshot> {
    shiftPlanningDay(day, 0);
    return this.read(agent => this.snapshot(agent, day));
  }
  private async snapshot(agent: VaultAgent, day: string): Promise<VaultPlanningSnapshot> {
    let total = 0;
    const readNote = async (path: string): Promise<string | null> => {
      const file = await agent.read(path);
      if (!file) return null;
      if (file.size > MAX_NOTE_BYTES) throw new Error("A selected note exceeds its byte limit");
      if (file.text === null) throw new Error("A selected note is not UTF-8 text");
      total += file.size;
      if (total > MAX_INPUT_BYTES) throw new Error("Planning inputs exceed their aggregate limit");
      return file.text;
    };
    const target = await readNote(vaultDayPath(this.scope, day));
    const template = await readNote(this.scope.templatePath);
    if (template === null) throw new Error("The current daily template is unavailable");
    // Only dated notes directly in the journal folder, before the day; newest three.
    const directory = `${this.scope.journalDirectory}/`, dates: string[] = [];
    for (const file of await agent.list(directory)) {
      const name = file.path.slice(directory.length);
      if (!/^\d{4}-\d{2}-\d{2}\.md$/.test(name)) continue;
      const date = name.slice(0, -3);
      try { shiftPlanningDay(date, 0); } catch { continue; }
      if (date < day) dates.push(date);
    }
    const recent: VaultPlanningSnapshot["recent"] = [];
    for (const date of dates.sort().reverse().slice(0, 3)) {
      const path = vaultDayPath(this.scope, date), text = await readNote(path);
      if (text !== null) recent.push({ path, text });
    }
    return { day, checkedAt: new Date().toISOString(), revision: vaultNoteRevision(target), target, template, recent };
  }

  /** The day's note for the app's Today view, or null when it does not exist yet. */
  async readDay(day: string): Promise<{ day: string; text: string | null; revision: string }> {
    shiftPlanningDay(day, 0);
    const file = await this.read(agent => agent.read(vaultDayPath(this.scope, day)));
    if (file && (file.text === null || file.size > MAX_NOTE_BYTES)) throw new Error("The daily note is not readable text");
    const text = file?.text ?? null;
    return { day, text, revision: vaultNoteRevision(text) };
  }

  /**
   * The owner ticked or unticked a checklist line in the app. Only that line changes, and only while it still reads as
   * the app showed it; any other edit made meanwhile is kept, and a changed line is a conflict, not a guess.
   */
  async setTask(day: string, line: number, expected: string, checked: boolean, run: string): Promise<{ status: "synced" | "conflict"; text: string | null; revision: string }> {
    shiftPlanningDay(day, 0);
    const path = vaultDayPath(this.scope, day), agent = this.agent(run);
    const current = await agent.read(path);
    if (!current || current.text === null) return { status: "conflict", text: null, revision: vaultNoteRevision(null) };
    const lines = current.text.split("\n");
    const before = lines[line];
    // A note saved with Windows line ends keeps them; the app shows the line without its "\r".
    const bare = (value: string) => value.replace(/\r$/, "");
    if (before === undefined || bare(before) !== bare(expected) || !/^\s*[-*+] \[[ xX]\]/.test(before)) return { status: "conflict", text: current.text, revision: vaultNoteRevision(current.text) };
    lines[line] = before.replace(/\[[ xX]\]/, checked ? "[x]" : "[ ]");
    const text = lines.join("\n");
    if (text === current.text) return { status: "synced", text, revision: vaultNoteRevision(text) };
    const result = await agent.replaceIfUnchanged(path, text, { baseRev: current.rev ?? null, toolCall: run });
    if (result.status === "committed" || result.status === "unchanged") return { status: "synced", text, revision: vaultNoteRevision(text) };
    const latest = await agent.read(path);
    return { status: "conflict", text: latest?.text ?? null, revision: vaultNoteRevision(latest?.text ?? null) };
  }

  /**
   * One owner-requested edit of a day's note. `edit` finds its line by what it says in the note as it is now, and the
   * write is a compare-and-swap; a note that changed between the read and the write is read and edited once more.
   * `synced` carries what `edit` did, which may be nothing (line not found, or already as asked).
   */
  async editDay(day: string, run: string, edit: (text: string) => NoteLineResult): Promise<{ status: "synced"; result: NoteLineResult } | { status: "missing" | "conflict" }> {
    shiftPlanningDay(day, 0);
    const path = vaultDayPath(this.scope, day);
    for (let attempt = 0; attempt < 2; attempt++) {
      const agent = this.agent(run);
      const current = await agent.read(path);
      if (!current || current.text === null) return { status: "missing" };
      const result = edit(current.text);
      if (result.status !== "edited") return { status: "synced", result };
      if (new TextEncoder().encode(result.text).length > MAX_NOTE_BYTES) throw new Error("The edited note exceeds its byte limit");
      const written = await agent.replaceIfUnchanged(path, result.text, { baseRev: current.rev ?? null, toolCall: run });
      if (written.status === "committed" || written.status === "unchanged") return { status: "synced", result };
    }
    return { status: "conflict" };
  }

  async applyNote(value: VaultPlanningApply): Promise<VaultPlanningResult> {
    const intent = parseVaultApply(value), path = vaultDayPath(this.scope, intent.day);
    const checked = () => new Date().toISOString();
    let revision = intent.beforeRevision;
    try {
      const agent = this.agent(intent.intentId);
      const current = await agent.read(path);
      if (current && current.text === null) return { status: "conflict", revision, checkedAt: checked(), issue: "The daily note is not UTF-8 text; owner review is required" };
      const text = current?.text ?? null;
      revision = vaultNoteRevision(text);
      // Also covers a retry after a lost response: the earlier commit already landed.
      if (text === intent.text) return { status: "synced", revision, checkedAt: checked() };
      if (revision !== intent.beforeRevision) return { status: "conflict", revision, checkedAt: checked(), issue: "Daily note changed after planning; no replacement was made" };
      // Expiry is checked right before the only write.
      if (!Number.isFinite(Date.parse(intent.expiresAt)) || Date.parse(intent.expiresAt) <= Date.now()) throw new Error("Daily write authorization has expired");
      const result = await agent.replaceIfUnchanged(path, intent.text, { baseRev: current?.rev ?? null, toolCall: intent.intentId });
      if (result.status === "committed" || result.status === "unchanged") return { status: "synced", revision: vaultNoteRevision(intent.text), checkedAt: checked() };
      if (result.status === "changed") return { status: "conflict", revision, checkedAt: checked(), issue: "Daily note changed between the read and the commit; no replacement was made" };
      throw new Error(`Unexpected obsy result: ${result.status}`);
    } catch {
      // Retrying the same intent is safe: the next read finds the intended text if the commit landed.
      return { status: "unconfirmed", revision, checkedAt: checked(), issue: "The obsy commit was not confirmed; retain this intent and resume it to check" };
    }
  }
}
