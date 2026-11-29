import type { VaultPlanningApply, VaultPlanningResult, VaultPlanningSnapshot } from "../shared/vault-planning.js";
import type { NoteLineResult } from "../shared/note-edit.js";
import type { NoteEditor } from "./journal.js";
import type { VaultPlanningClient } from "./planning-runtime.js";
import type { Database } from "./store.js";

/**
 * Parts of the `Assistant` Durable Object (index.ts) that hold a decision of their own. They are here so tests can
 * run them without the Workers runtime that index.ts needs.
 */

/**
 * The time zone every store and clock of the coordinator uses. An invalid `UMPI_TIMEZONE` does not stop the Durable
 * Object from starting: the stores run on UTC, and `issue` says what to fix. Model turns wait until it is fixed,
 * because a reminder or a day set in the wrong zone is worse than none.
 */
export function resolveTimezone(value: string | undefined): { timezone: string; issue?: string } {
  const wanted = value || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: wanted }).format();
    return { timezone: wanted };
  } catch {
    return { timezone: "UTC", issue: "Invalid UMPI_TIMEZONE; configure an IANA timezone such as Europe/Paris. Umpi uses UTC until then, and sends no new model turns." };
  }
}

/**
 * Umpi's own public address, for cloud machines to reach the model gateway. It is learnt from requests whose
 * credential was checked, so an unauthenticated request cannot point cloud machines at another host. It is written
 * only when it changes: every authenticated request offers it, and most are reads.
 */
export class PublicOrigin {
  private known?: string;
  constructor(private readonly db: Database) {
    db.all("CREATE TABLE IF NOT EXISTS umpi_public_origin (id INTEGER PRIMARY KEY, origin TEXT NOT NULL)");
  }
  read(): string | undefined {
    this.known ??= this.db.all<{ origin: string }>("SELECT origin FROM umpi_public_origin WHERE id=1")[0]?.origin;
    return this.known;
  }
  /** Call only after the request's credential was checked. Returns whether the stored address changed. */
  record(requestUrl: string): boolean {
    const url = new URL(requestUrl);
    if (url.protocol !== "https:" || url.origin === this.read()) return false;
    this.db.all("INSERT INTO umpi_public_origin VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET origin=excluded.origin", url.origin);
    this.known = url.origin;
    return true;
  }
}

/** A reconciliation fault message; protected status shows it until a later run has no failed stage. */
export const RECONCILE_ISSUE = "Coordinator reconciliation failed in:";
/** The model issue after a reconciliation: a fault message when stages failed, and a cleared fault once they all ran. */
export function reconcileIssue(current: string | undefined, failed: readonly string[]): string | undefined {
  if (failed.length) return `${RECONCILE_ISSUE} ${failed.join(", ")}. Other work continued; a retry is scheduled. Protected status lists the faults.`;
  return current?.startsWith(RECONCILE_ISSUE) ? undefined : current;
}

/**
 * The notes vault with a call after each note write Umpi makes: a daily-note write from planning or the journal, or a
 * one-line edit. The phone widgets show today's open tasks, so `changed` moves their stamp and the phone reads them
 * again. A write that did not go through calls it too: reading the note again costs less than a stale widget.
 */
export function watchNoteWrites<Client extends VaultPlanningClient & NoteEditor>(client: Client, changed: () => void): VaultPlanningClient & NoteEditor {
  const after = <T>(work: Promise<T>): Promise<T> => work.finally(() => { try { changed(); } catch { /* The widget refreshes on its next read. */ } });
  return {
    getSnapshot: (day: string): Promise<VaultPlanningSnapshot> => client.getSnapshot(day),
    applyNote: (intent: VaultPlanningApply): Promise<VaultPlanningResult> => after(client.applyNote(intent)),
    editDay: (day: string, run: string, edit: (text: string) => NoteLineResult) => after(client.editDay(day, run, edit)),
  };
}
