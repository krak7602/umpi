import { InputError } from "../shared/protocol.js";
import { DecisionUnavailable, type Decisions } from "./decisions.js";
import type { Database } from "./store.js";

/**
 * Search over the owner's past: nightly digests and the day's conversation text, in the Durable Object's own
 * SQLite, so it needs no extra service or storage. Each passage is found two ways and the rankings are fused:
 * BM25 keyword ranking (SQLite FTS5, with English stemming) and meaning (256-dimension embeddings stored as int8,
 * scanned in full). The fused candidates are then reranked by a cross-encoder. At personal scale a full scan is a few
 * megabytes; no approximate index is needed.
 */
export interface HistoryPassage { id: string; source: "digest" | "conversation"; period: string; at: number; text: string }
export interface HistoryMatch { id: string; source: string; period: string; at: string; text: string; keyword: boolean; meaning: boolean; reranked: boolean }
/**
 * What one search ran besides keyword ranking. `meaning` is the query embedding; `rerank` is "not needed" when at
 * most one candidate was found. "unavailable" means the decision service is off, its budget is used, or the call failed.
 */
export interface HistorySteps { meaning: "ran" | "unavailable"; rerank: "ran" | "unavailable" | "not needed" }
export interface HistorySearchOptions { source?: HistoryPassage["source"]; limit?: number; from?: number; to?: number; /** Names the caller in decision usage. */ purpose?: string }

const RRF_K = 60;
/** Fused candidates the reranker reads. */
const RERANK_CANDIDATES = 30;
const FTS_TABLE = "CREATE VIRTUAL TABLE IF NOT EXISTS umpi_history_fts USING fts5(id UNINDEXED, text, tokenize='porter unicode61 remove_diacritics 2')";
const CANDIDATES = 40;
const EMBED_BATCH = 32;
const EMBED_WAIT_MS = 60_000, EMBED_MAX_WAIT_MS = 3_600_000;

/** int8 per dimension, stored as base64 text: 256 dimensions are 344 characters. */
function quantize(vector: number[]): string {
  let binary = "";
  for (const value of vector) binary += String.fromCharCode(Math.max(-127, Math.min(127, Math.round(value * 127))) & 0xff);
  return btoa(binary);
}
function dot(query: number[], encoded: string): number {
  const binary = atob(encoded);
  let sum = 0;
  for (let i = 0; i < binary.length && i < query.length; i++) { const byte = binary.charCodeAt(i); sum += query[i]! * (byte > 127 ? byte - 256 : byte); }
  return sum / 127;
}
/** FTS5 query from plain words: each word quoted, any may match. */
export function ftsQuery(query: string): string {
  const words = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 1))].slice(0, 12);
  if (!words.length) throw new InputError("Search needs at least one word");
  return words.map(word => `"${word}"`).join(" OR ");
}

export class HistoryIndex {
  constructor(private readonly db: Database, private readonly decisions?: Decisions) {
    for (const sql of [
      "CREATE TABLE IF NOT EXISTS umpi_history (id TEXT PRIMARY KEY, source TEXT NOT NULL, period TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL, vec TEXT)",
      "CREATE INDEX IF NOT EXISTS umpi_history_unembedded ON umpi_history(at) WHERE vec IS NULL",
    ]) db.all(sql);
    // The keyword index moved to the stemming tokenizer; an older index is rebuilt from the passages once.
    const existing = db.all<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name='umpi_history_fts'")[0]?.sql;
    if (existing && !existing.includes("porter")) {
      db.transaction(() => {
        db.all("DROP TABLE umpi_history_fts");
        db.all(FTS_TABLE);
        db.all("INSERT INTO umpi_history_fts (id, text) SELECT id, text FROM umpi_history");
      });
    } else if (!existing) db.all(FTS_TABLE);
  }
  /** Adds or replaces passages; a changed passage is embedded again. A passage whose text is unchanged keeps its vector, and takes a new time. */
  put(passages: HistoryPassage[]): void {
    this.db.transaction(() => {
      for (const passage of passages) {
        const old = this.db.all<{ text: string; at: number; period: string }>("SELECT text, at, period FROM umpi_history WHERE id=?", passage.id)[0];
        if (old?.text === passage.text) {
          if (old.at !== passage.at || old.period !== passage.period) this.db.all("UPDATE umpi_history SET at=?, period=? WHERE id=?", passage.at, passage.period, passage.id);
          continue;
        }
        this.db.all("INSERT INTO umpi_history VALUES (?,?,?,?,?,NULL) ON CONFLICT(id) DO UPDATE SET source=excluded.source,period=excluded.period,at=excluded.at,text=excluded.text,vec=NULL",
          passage.id, passage.source, passage.period, passage.at, passage.text);
        this.db.all("DELETE FROM umpi_history_fts WHERE id=?", passage.id);
        this.db.all("INSERT INTO umpi_history_fts (id, text) VALUES (?,?)", passage.id, passage.text);
      }
    });
  }
  /** Drops passages of a source older than `before`, such as conversation text past its retention. */
  prune(source: HistoryPassage["source"], before: number): void {
    this.db.transaction(() => {
      for (const row of this.db.all<{ id: string }>("SELECT id FROM umpi_history WHERE source=? AND at<?", source, before)) this.db.all("DELETE FROM umpi_history_fts WHERE id=?", row.id);
      this.db.all("DELETE FROM umpi_history WHERE source=? AND at<?", source, before);
    });
  }
  /** Drops passages whose id starts with `prefix` and is not in `keep`, such as notes a rewritten day no longer has. */
  removeExcept(prefix: string, keep: string[]): void {
    const kept = new Set(keep);
    this.db.transaction(() => {
      for (const row of this.db.all<{ id: string }>("SELECT id FROM umpi_history WHERE substr(id, 1, ?)=?", prefix.length, prefix)) {
        if (kept.has(row.id)) continue;
        this.db.all("DELETE FROM umpi_history_fts WHERE id=?", row.id);
        this.db.all("DELETE FROM umpi_history WHERE id=?", row.id);
      }
    });
  }
  /** Drops day digests and their notes for days before `day` (YYYY-MM-DD), with the stored day digests. */
  pruneDays(day: string): void {
    this.db.transaction(() => {
      const old = "source='digest' AND (substr(id, 1, 4)='day:' OR substr(id, 1, 5)='note:') AND period<?";
      for (const row of this.db.all<{ id: string }>(`SELECT id FROM umpi_history WHERE ${old}`, day)) this.db.all("DELETE FROM umpi_history_fts WHERE id=?", row.id);
      this.db.all(`DELETE FROM umpi_history WHERE ${old}`, day);
    });
  }
  unembedded(): number { return this.db.all<{ n: number }>("SELECT count(*) AS n FROM umpi_history WHERE vec IS NULL")[0]?.n ?? 0; }
  /** Embed calls that failed in a row in this instance; each doubles the wait before the next try. */
  private embedFailures = 0;
  private lastEmbedAt = 0;
  /**
   * When `embedPending` should run next: a minute after the last batch, later after failed calls (doubling up to an
   * hour), and not before the next month while the decision budget is used. Undefined when nothing waits.
   */
  nextEmbedDue(now = Date.now()): number | undefined {
    if (!this.decisions?.available() || this.unembedded() === 0) return undefined;
    if (this.decisions.budgetUsed()) return this.decisions.budgetResetsAt();
    const wait = Math.min(EMBED_WAIT_MS * 2 ** this.embedFailures, EMBED_MAX_WAIT_MS);
    return Math.max(now, this.lastEmbedAt + wait);
  }
  /** Embeds waiting passages in batches; returns how many were embedded. Unavailable models leave them for later. */
  async embedPending(maxBatches = 4): Promise<number> {
    if (!this.decisions?.available() || this.decisions.budgetUsed()) return 0;
    let done = 0;
    for (let batch = 0; batch < maxBatches; batch++) {
      const rows = this.db.all<{ id: string; text: string }>("SELECT id, text FROM umpi_history WHERE vec IS NULL ORDER BY at DESC LIMIT ?", EMBED_BATCH);
      if (!rows.length) break;
      let vectors: number[][];
      this.lastEmbedAt = Date.now();
      try { vectors = await this.decisions.embed("history", rows.map(row => row.text), "document"); this.embedFailures = 0; }
      catch (error) {
        if (!(error instanceof DecisionUnavailable)) throw error;
        this.embedFailures = Math.min(this.embedFailures + 1, 6);
        break;
      }
      this.db.transaction(() => rows.forEach((row, index) => this.db.all("UPDATE umpi_history SET vec=? WHERE id=? AND vec IS NULL", quantize(vectors[index]!), row.id)));
      done += rows.length;
    }
    return done;
  }

  /**
   * Keyword and meaning rankings fused by reciprocal rank, then reranked by the cross-encoder. Meaning or reranking
   * is skipped when its model is unavailable. `from` and `to` bound the passage time in milliseconds.
   */
  async search(query: string, options: HistorySearchOptions = {}): Promise<HistoryMatch[]> {
    return (await this.searchWithSteps(query, options)).matches;
  }
  /** The same search, with the steps that ran, so a caller can tell a full search from a keyword-only one. */
  async searchWithSteps(query: string, options: HistorySearchOptions = {}): Promise<{ matches: HistoryMatch[]; steps: HistorySteps }> {
    const limit = Math.min(options.limit ?? 8, 20), purpose = options.purpose ?? "history-search";
    const steps: HistorySteps = { meaning: "unavailable", rerank: "not needed" };
    const where: string[] = [], bindings: (string | number)[] = [];
    if (options.source) { where.push("h.source=?"); bindings.push(options.source); }
    if (options.from !== undefined) { where.push("h.at>=?"); bindings.push(options.from); }
    if (options.to !== undefined) { where.push("h.at<?"); bindings.push(options.to); }
    const filter = where.length ? ` AND ${where.join(" AND ")}` : "";
    const keyword = this.db.all<{ id: string }>(`SELECT f.id AS id FROM umpi_history_fts f JOIN umpi_history h ON h.id=f.id WHERE umpi_history_fts MATCH ?${filter} ORDER BY bm25(umpi_history_fts) LIMIT ?`,
      ftsQuery(query), ...bindings, CANDIDATES).map(row => row.id);
    let meaning: string[] = [];
    if (this.decisions?.available()) {
      try {
        const [vector] = await this.decisions.embed(purpose, [query], "query");
        meaning = this.db.all<{ id: string; vec: string }>(`SELECT h.id AS id, h.vec AS vec FROM umpi_history h WHERE h.vec IS NOT NULL${filter}`, ...bindings)
          .map(row => ({ id: row.id, score: dot(vector!, row.vec) })).sort((a, b) => b.score - a.score).slice(0, CANDIDATES).map(row => row.id);
        steps.meaning = "ran";
      } catch (error) { if (!(error instanceof DecisionUnavailable)) throw error; }
    }
    const fused = new Map<string, number>();
    keyword.forEach((id, rank) => fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + rank + 1)));
    meaning.forEach((id, rank) => fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + rank + 1)));
    const candidates = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, RERANK_CANDIDATES).map(([id]) => id);
    if (!candidates.length) return { matches: [], steps };
    const rows = this.db.all<{ id: string; source: string; period: string; at: number; text: string }>(`SELECT id, source, period, at, text FROM umpi_history WHERE id IN (${candidates.map(() => "?").join(",")})`, ...candidates);
    const byId = new Map(rows.map(row => [row.id, row]));
    let ordered = candidates.filter(id => byId.has(id)), reranked = false;
    if (ordered.length > 1) {
      steps.rerank = "unavailable";
      if (this.decisions?.available()) {
        try {
          const scores = await this.decisions.rerank(purpose, query, ordered.map(id => byId.get(id)!.text));
          ordered = ordered.map((id, index) => ({ id, score: scores[index]! })).sort((a, b) => b.score - a.score).map(item => item.id);
          reranked = true; steps.rerank = "ran";
        } catch (error) { if (!(error instanceof DecisionUnavailable)) throw error; }
      }
    }
    return { steps, matches: ordered.slice(0, limit).map(id => { const row = byId.get(id)!;
      return { id, source: row.source, period: row.period, at: new Date(row.at).toISOString(), text: row.text.slice(0, 1_500), keyword: keyword.includes(id), meaning: meaning.includes(id), reranked }; }) };
  }
  status(): object {
    const rows = this.db.all<{ source: string; n: number; embedded: number }>("SELECT source, count(*) AS n, sum(vec IS NOT NULL) AS embedded FROM umpi_history GROUP BY source");
    return Object.fromEntries(rows.map(row => [row.source, { passages: row.n, embedded: row.embedded }]));
  }
}

