import { parseGmailCredentials, readGmailChanges } from "./gmail.js";
import { MAIL_PRIMARY_ACCOUNT, MailStore } from "./mail-store.js";
import type { MailScreen } from "./mail-screen.js";
import type { MailFact } from "./mail-facts.js";
import { REPLY_SETTLED, type ReplyCheck } from "./mail-replies.js";
import { StateError } from "./store.js";

export interface MailAccountCredentials { id: string; credentials: string }
export const MAIL_ACCOUNT_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_MAIL_ACCOUNTS = 4;
/** Screens per drive; the rest wait for the next wake a minute later. */
const MAIL_SCREEN_PER_DRIVE = 120;
const MAIL_SCREEN_PARALLEL = 6;
const MAIL_SCREEN_RESUME_MS = 60_000;
/** Reply checks per drive; each is one decision call per open request in the thread. */
const MAIL_REPLY_CHECKS_PER_DRIVE = 40;

/**
 * `UMPI_GMAIL_CREDENTIALS` holds either one Gmail grant (the primary mailbox) or
 * `{ "accounts": [{ "id": "primary", ...grant }, { "id": "domain", ...grant }] }`.
 * Invalid entries are dropped, never partially trusted.
 */
export function parseMailAccounts(secret: string | undefined): MailAccountCredentials[] {
  let value: unknown;
  try { value = JSON.parse(secret ?? "null"); } catch { return []; }
  if (value && typeof value === "object" && !Array.isArray(value) && Array.isArray((value as { accounts?: unknown }).accounts)) {
    const result: MailAccountCredentials[] = [];
    for (const entry of (value as { accounts: unknown[] }).accounts.slice(0, MAX_MAIL_ACCOUNTS)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const { id, ...grant } = entry as Record<string, unknown>;
      if (typeof id !== "string" || !MAIL_ACCOUNT_PATTERN.test(id) || result.some(account => account.id === id)) continue;
      try { result.push({ id, credentials: JSON.stringify(parseGmailCredentials(grant)) }); } catch { /* unusable grant */ }
    }
    return result;
  }
  try { return [{ id: MAIL_PRIMARY_ACCOUNT, credentials: JSON.stringify(parseGmailCredentials(value)) }]; }
  catch { return []; }
}

export class MailRuntime {
  private syncing?: Promise<void>;
  readonly accounts: MailAccountCredentials[];
  constructor(readonly store: MailStore, credentials: string | undefined, readonly wake: () => Promise<void>, private readonly screen?: MailScreen, private readonly fact?: MailFact,
    private readonly replyCheck?: ReplyCheck) {
    this.accounts = parseMailAccounts(credentials);
    store.screening = screen !== undefined;
  }
  available(): boolean { return this.accounts.length > 0; }
  private ids(): string[] {
    // Without any grant, the primary row still surfaces "authorization not configured" instead of silence.
    return this.accounts.length ? this.accounts.map(account => account.id) : [MAIL_PRIMARY_ACCOUNT];
  }
  /** Mail work runs only while both mail follow-through and proactive delivery are on, like the sync itself. */
  private active(): boolean { return this.store.settings().enabled && this.store.proactive.settings().enabled; }
  private waitingScreen(): boolean { return this.screen !== undefined && this.active() && this.store.unscreened(1).length > 0; }
  /** Work that does not wait for the next sync: screening, and owner replies still to check. */
  private waitingWork(): boolean { return this.waitingScreen() || (this.active() && this.store.replyChecks(1).length > 0); }
  nextDue(now = Date.now()): number | undefined {
    const due = this.store.nextDue(this.ids(), now);
    return this.waitingWork() ? Math.min(due ?? Infinity, now + MAIL_SCREEN_RESUME_MS) : due;
  }
  async drive(now = Date.now()): Promise<void> {
    this.store.releaseSnoozes(now);
    this.store.ensureAccounts(this.ids(), now);
    if (!this.store.dueAccounts(this.ids(), now).length && !this.waitingWork()) return;
    if (!this.syncing) this.syncing = this.sync(now).finally(() => { this.syncing = undefined; });
    await this.syncing;
  }
  private async sync(now: number): Promise<void> {
    for (const accountId of this.store.dueAccounts(this.ids(), now)) {
      const request = this.store.syncRequest(accountId);
      const account = this.accounts.find(candidate => candidate.id === accountId);
      if (!account) {
        this.store.failSync(accountId, request.settingsVersion, "Gmail authorization is not configured.", now);
        continue;
      }
      const result = await readGmailChanges(account.credentials, request, now);
      try { this.store.applySync(accountId, request.settingsVersion, result, Date.now()); }
      catch (error) {
        // Mail settings changed or were paused while Gmail was read. The result belongs to the old settings, so it is
        // dropped; the next drive syncs under the new ones.
        const settings = this.store.settings();
        if (error instanceof StateError && error.status === 409 && (settings.version !== request.settingsVersion || !settings.enabled)) continue;
        throw error;
      }
    }
    await this.checkReplies();
    await this.screenPending();
    await this.wake();
  }
  /**
   * The owner answered these threads: a request the reply confidently answers is marked replied. Without the decision
   * service, or when it is unsure or fails, the state stays and the fact still shows when the owner replied.
   */
  private async checkReplies(): Promise<void> {
    for (const thread of this.store.replyChecks(MAIL_REPLY_CHECKS_PER_DRIVE)) {
      const check = thread.replyCheck!, settled: string[] = [];
      for (const id of this.replyCheck ? check.factIds : []) {
        const fact = this.store.situation?.fact(id);
        if (!fact) continue;
        const probability = await this.replyCheck!({ fact, request: check.request, reply: check.reply }).catch(() => null);
        if (probability !== null && probability >= REPLY_SETTLED) settled.push(id);
      }
      this.store.applyReplyCheck(thread.id, thread.providerVersion, settled, Date.now());
    }
  }
  /** Screens new threads before any review sees them. A failed call passes the thread to the review. */
  private async screenPending(): Promise<void> {
    const screen = this.screen;
    if (!screen || !this.active()) return;
    let screened = 0;
    while (screened < MAIL_SCREEN_PER_DRIVE) {
      const batch = this.store.unscreened(MAIL_SCREEN_PARALLEL);
      if (!batch.length) break;
      await Promise.all(batch.map(async thread => {
        const input = this.store.screenInput(thread);
        const verdict = await screen(input).catch(() => null);
        this.store.applyScreen(thread.id, thread.providerVersion, verdict, Date.now());
        // A fact without anything for the owner is recorded by the decision models; an unsure one goes to the review.
        if (this.fact && this.store.factOnly(thread.id)) {
          const extracted = await this.fact({ ...input, receivedAt: thread.receivedAt }).catch(() => null);
          if (extracted) this.store.recordFact(thread.id, thread.providerVersion, extracted, Date.now());
        }
      }));
      screened += batch.length;
    }
    if (screened) this.store.screened(Date.now());
  }
  async check(rebootstrap = false): Promise<void> {
    this.store.ensureAccounts(this.ids());
    this.store.requestCheck(Date.now(), rebootstrap);
    await this.wake();
  }
  status(): object { return { authorizationConfigured: this.available(), configuredAccounts: this.accounts.map(account => account.id), ...this.store.status() }; }
}
