---
title: Assistant core verification
aliases: [real model smoke, coordinator restart verification, subscription transport evidence]
updated: 2026-11-30
---

# Assistant core verification

## Current

### Scope and method

Verification combines isolated real-runtime scenarios, regression tests, build dry runs, and bounded reference-deployment smokes. It distinguishes:

- Scripted provider checks from real model inference.
- Local workerd from hosted Cloudflare behavior.
- Synthetic Telegram updates from human-originated messages.
- APNs acceptance from device delivery.
- A stop request from observed process or provider shutdown.
- An acknowledged note upload from delivery to every synced device.

Fixtures use synthetic content and private temporary storage. Credentials, account identities, deployment origins, device identifiers, browser snapshots, screenshots, and personal note contents stay outside the repository and public evidence.

### Core coordinator behavior

The real Worker router, Pi Durable host, Durable Object SQLite state, and Mac protocol exercised:

| Scenario | Observed result |
| --- | --- |
| Model tool turn | The configured subscription model completed a turn and invoked a registered tool |
| Create then correct work | Existing job and reminder identities remained stable while their versions and content advanced |
| Duplicate admission | Repeating the same admission ID and content returned the existing operation; changed content conflicted |
| Version-bound approval | Missing and stale versions did not start a command |
| Conversation during execution | A foreground reply completed while an approved Mac command was still running |
| Coordinator interruption | The Mac retained its result and did not interpret disconnect as cancellation |
| Restart recovery | The saved completion was accepted once and the external fixture effect occurred once |
| Authorization boundaries | Missing, wrong-role, and cross-role credentials were rejected |

These checks establish durable ownership for the exercised cases. They do not prove exactly-once behavior for arbitrary external systems.

### Hosted deployment verification

A bounded hosted reference deployment exercised a Custom Domain with `workers.dev` and preview URLs disabled. Operator-specific resource names and routing remain private.

Observed hosted behavior included:

- Subscription-backed inference through coordinator-owned OAuth.
- Real Telegram ingress and confirmed outbound Bot API acceptance.
- Webhook owner/chat/secret enforcement and duplicate-update reuse.
- Durable reminder firing and separate delivery state.
- Version-bound Mac approval, real command execution, reconnect, and result delivery.
- Protected API rejection for missing and cross-role credentials.
- Eventual Durable Object code cutover after deployment metadata had already advanced.

Synthetic owner-shaped Telegram updates were used for some bounded transport smokes. They exercised real webhook routing, model turns, scheduling, and Bot API calls, but were not represented as new human messages or proof of client presentation.

The deployment exposed one workerd-specific transport issue: `fetch` rejected `redirect: "error"` before request dispatch. The maintained adapter uses `manual`, refuses redirects, and treats unconfirmed responses as uncertain rather than successful delivery.

### Telegram voice-note verification

A bounded OGG/Opus fixture exercised the real Telegram file download, subscription-backed transcription, ordinary Pi input, and text reply path.

Observed boundaries:

- Owner authorization happened before media download.
- The expected speech text reached the assistant.
- Telegram accepted the resulting text reply.
- Replaying the same update did not dispatch transcription again.
- A failed voice item did not block a later text item.
- Raw audio did not enter SQLite, model history, or logs.

The smoke does not establish arbitrary codec/language accuracy, noisy-speech quality, human readership, or provider billing behavior.

### Memory and reviewed context verification

Real SQLite and source-bridge scenarios exercised:

- Selected context present in provider-bound prompts without per-turn retrieval.
- Persistence through Worker restart and transcript compaction.
- Agent-authored proposals excluded from committed memory until owner review.
- Atomic approval/rejection, immutable revision history, and replay-safe decisions.
- Stale review rejection after a newer source edit.
- Topic restoration without replacing unrelated current topics.
- Bidirectional selected-section synchronization that preserved unselected note bytes.
- Visible divergence instead of silent overwrite when native and source edits conflicted.

Fixtures contained synthetic facts. No personal memory content is retained in the repository.

### Proactive scheduling verification

An isolated real workerd process exercised the lifecycle queue, Durable Object SQLite, and protected API. It enabled a disposable scheduler, created a responsibility, scheduled a wake before the next heartbeat, restarted before the deadline, and observed one recovered background admission.

Additional checks covered moved/cancelled wake-ups, stale-version rejection, recurrence and expiry, linked-job coalescing, quiet hours including DST, foreground priority, silent no-action outcomes, and notification deduplication. Scheduling starts paused for new installations.

### Daily-planning verification

Synthetic and bounded provider-backed scenarios exercised:

- Dated briefs, current-day coalescing, and manual versus scheduled preparation.
- Read-only Calendar coverage, OAuth state/PKCE, redirect refusal, and stable event identities.
- Template/current/prior-note projection with protected headings.
- Immutable before/after note-write intents.
- Stale-source conflict instead of overwrite.
- Interrupted post-write synchronization retained for explicit reconciliation.
- Fresh scratch restore, acknowledged Headless Sync, checkpoint integrity, and container stop.

An acknowledged sync is evidence for the client operation, not phone-side receipt or cross-device compare-and-swap. The pinned Headless client has documented concurrent deletion/clearing limits. This adapter was retired on 2026-10-21, when daily notes moved to the obsy vault over an R2 binding; the compare-and-swap write and conflict checks above still apply to that path, and the Headless-specific evidence is historical.

### Coding-task verification

The coding paths were exercised with generic repositories and private temporary copies:

| Path | Observed result |
| --- | --- |
| Native Mac copy | Included selected uncommitted source, ran real tools, returned a patch, and left original bytes and Git index unchanged |
| Linux container | Built and ran as a non-root user, restored the approved source, executed a failing-before/passing-after check, and returned only the expected patch |
| Descendant supervision | The Linux supervisor reaped a deliberately detached descendant; the native contract remained foreground-process-group supervision only |
| Deadline and cancellation | Terminal receipts distinguished confirmed stop from uncertainty |
| Cloud checkpoint | The retained archive matched its digest and the provider reported no owned active instance after completion |
| Source export | Only a reviewed generic source archive was uploaded; runners received no model or vault credential |

Mac execution is not a filesystem sandbox. Linux descendant evidence does not generalize to macOS. Source filters exclude known private paths but cannot prove arbitrary source is secret-free.

### Native companion verification

Isolated coordinator and simulator checks exercised:

- Swift 6 app, WidgetKit extension, and native tests.
- Scoped pairing and Keychain-backed credentials.
- Workflow composition, drafts across refresh/restart, stale revisions, replay, and revocation.
- Native command review and device-effect acknowledgements.
- Notification and AlarmKit capability/failure paths.
- APNs request construction, transport acceptance/failure classification, and Live Activity payloads.

A separately authorized physical-device check observed one notification and AlarmKit ringing, including one request registered while the device was reported locked. Public evidence retains only that compatibility result. It omits signing identifiers, device names/tokens, account metadata, exact timing, and the private test timeline. One successful device run is not a delivery guarantee under later throttling, cold starts, or different signing environments.

### Browser integration verification

Browser verification used separate layers:

- Compiled synthetic exporter tests for exact scope, timestamp precision, domain hashes, SameSite/partition handling, OAEP/GCM metadata integrity, and fail-closed parsing.
- Real local Chromium driver tests for observe, refs, fill, click, native Enter, contenteditable, PNG, request policy, stale refs, credential controls, and actual context closure.
- Real native Aside tests against controlled pages, including original-tab ownership and uncertain lost-REPL recovery.
- Hosted Browser Run tests for fixed encrypted snapshot import, public-page observation, provider session identity, targeted destruction, and observed absence.
- Durable expiry/cleanup checks against actual local R2 objects.

The maintained cloud path confirmed owned-session stop after an earlier unconfirmed shutdown remained uncertain and was reconciled without replay. Live-account portability remains bounded by the anonymized [session portability evidence](browser-session-portability.md).

### Subagent verification

Native Pi background delegation exercised:

- Two focused assistant children in separate conversations.
- Parent availability while children ran.
- Automatic immutable report admission and parent follow-up.
- Two coding children inside one already approved private copy.
- Parent integration with a real combined check.
- Patch integrity, original-workspace preservation, and actual native stop.

Regression scenarios cover restart/replay, wrong-parent access, forbidden mutation and recursion, deadline preservation, correction/cancellation versions, capacity, oversized reports, and interrupted application projection. The parent remains responsible for integration and verification.

### Public-source preparation verification

The first-public-commit audit found no usable credential, private key, OAuth token, Telegram token or numeric owner/chat ID, Cloudflare account ID, Apple team/key/app identifier, APNs device token, personal domain, owner name/handle, real deployment origin, or owner-specific absolute path in the candidate set.

Before publication:

- Public Worker and R2 names were changed to explicit placeholders.
- Private OAuth-registration and installed-system history was removed.
- Browser account evidence was anonymized.
- Device evidence was reduced to compatibility claims.
- Ignored private configuration remained mode `0600`.
- App signing defaults used reserved example identifiers.
- Generated icon assets contained no checked owner marker.
- Git had no prior commits, refs, reflog entries, or public history to scrub.

The root MIT license covers project-authored work only. MPL-2.0 Public Suffix List files are identified in [third-party notices](../../THIRD_PARTY_NOTICES.md). The `UNLICENSED` Obsidian Headless dependency that an earlier version of this entry named was removed with the Headless adapter on 2026-10-21.

### Model provider verification

On 2026-10-19, the primary model changed to `anthropic/claude-opus-5-5` through Claude subscription OAuth.

- A local Pi turn used Umpi's real assistant and response-style instructions, high effort, and one tool. It made a tool call and then answered from the tool result. Both requests used bearer OAuth, not `x-api-key`.
- Both responses carried `anthropic-ratelimit-unified-5h-*` and `-7d-*` plan quota headers, with `overage-status: rejected` and extra usage disabled. This shows plan-limit accounting on that account. It is not a billing statement.
- The hosted deployment reported the new provider as configured only after the Durable Object code cutover. That took about 4.5 minutes for the code and 5 minutes for the variables, while Mac pollers were active. Credential sync returned HTTP 400 until the code cutover.
- A real hosted control-channel message completed in about 6 seconds, with time and reminder tool calls. The `openai-codex` voice credential remained present.
- Pi issue #10063 reports `Invalid effort level` for accounts with a capped effort. This account accepted high effort, so no workaround was added.

### Mail review and situation verification

On 2026-10-19, hosted status showed 49 consecutive failed mail reviews and 627 threads waiting for triage under both the earlier and the current model. Each turn ended without a structured result. Pi Durable truncates tool results above 50 KB by default, and a 50-thread mail batch exceeded it, so the model received a partial list and the all-thread commit was rejected. Batches are now packed to 36 KB and 40 threads; a test asserts that batches with long threads stay under the limit.

An offline comparison on 40 recent non-promotional emails measured characters sent to the model:

| Method | Total characters | Median per email |
| --- | --- | --- |
| Previous extractor (plain part preferred, regex HTML stripping) | 198,459 | 1,436 |
| `markdown-for-agents` | 155,364 | 990 |
| `html-to-text` + quoted-reply trimming + footer cut | 111,278 | 829 |

`markdown-for-agents` rendered email layout tables as single Markdown table rows, which lost the line structure. In the chosen pipeline, currency amounts visible in the first 2,000 characters rose from 16 to 25. Every apparent loss of an order, reference, or date was a tracking parameter, bounce header, or link target, not message content. The benchmark used a private temporary copy that was deleted afterward.

Unit tests cover fact merging and expiry, owner corrections, rejected facts, facts-only backfill without notification, bulk-tab skipping, multiple mailboxes, timezone-correct spending windows, the brief schedule, and route authorization. Hosted extraction quality and brief delivery were not yet verified at the time of this entry.

### Daily-note workspace failure

On 2026-10-19 the 02:30 preparation and a manual retry both reported the private note workspace as unavailable. The situation record held an Obsidian Sync renewal failure from 2026-10-18. After the owner restored billing, a manual preparation synced the same evening. The failure mode is an external subscription, not a code defect. Daily notes have used the obsy vault, with no sync subscription in the write path, since 2026-10-21.

### Web watch verification

On 2026-11-23 the hosted coordinator exercised [web watches](../subsystems/assistant-runtime.md#web-watches) against one public ticketing site that answers a plain automated fetch with a challenge page.

- A saved copy of a venue page was five days old. The same read with `fresh` returned the day's own listing, and each page reported that day as `acquired`.
- Asked in plain words to set up a monitor, the owner conversation found the venue page, read it live, reported what it showed, and asked the owner for the links of two later dates that no search result held, because `read_web_page` and `create_web_watch` refuse a URL the model composed.
- `create_web_watch` on a condition that was already true saved nothing and reported it; the decision model gave the statement a probability of 0.88 on the live page text.
- `create_web_watch` on a title the page did not list saved a watch with the first check "not yet", decided by the phrase test without a model call. `check_web_watch` repeated that.
- `cancel_web_watch` in the same turn as `check_web_watch` was refused by the provenance guard, and ran on the owner's next message.

- After [approval cards](../subsystems/assistant-runtime.md#web-approval-cards) were added, the same request produced one `request_web_watch` card in the owner's chat, with two addresses marked as written by Umpi. Pressing it was left to the owner.

Not verified: a scheduled check that turns true and its message to the owner, a press on a links or watch card outside unit tests, the in-app browser on a phone, the unknown-streak and end-date messages (unit tests only), a number watch on a live page, and how often the provider's live fetch of this site fails over days.

### Automated checks and limits

The publication check passed `npm run typecheck`, the full Node test suite (600 tests at that time: 597 passed, 3 environment-gated skips), and the complete `npm run build` Wrangler dry run with both container images. Root and vault-runtime `npm audit --audit-level=high` reported zero vulnerabilities. All 18 maintained documentation pages were reachable from `README.md` with no missing local target or heading fragment. Candidate-source privacy scanning and the public `/`, `/privacy`, and `/terms` smoke also passed.

Authority checks have three standing checks, added on 2026-11-23 and expanded on 2026-11-30. `tests/authority.test.ts` covers the checks that a mutation experiment found untested: the background tool list, approval cards in quiet hours, the nightly run's own schedule, its single commit, the lesson limit, background mail reading, and `authorize` for one request of every route family. `tests/profiles.test.ts` builds the tool profiles with the function the coordinator calls (`buildProfiles` in `src/worker/profiles.ts`), verifies every profile tool has an explicit entry in `TOOL_TRUST_CLASS`, and compares them with `tests/fixtures/capabilities.json`: for each profile, each tool with its guards and classes. A change to who can call what is a diff of that file; `UPDATE_MANIFEST=1 npm test` rewrites it. The same test fails when the owner or background prompt (instruction sections plus tool definitions) grows more than 5% over `tests/fixtures/prompt-size.json`. `npm run test:mutants` (`scripts/mutate-authority.mjs`) removes each listed check in a temporary copy of the tree and reports whether a test noticed; every mutant must still pass `tsc` (a compile-only break fails the run as `NO COMPILE`). It is run by hand and takes about 25 seconds per mutant. On 2026-11-30 it has 52 mutants: 50 killed by runtime tests and 2 known survivors in `src/worker/index.ts`, which no test can import (authorization before the coordinator's routes, and the delivery-holds dependency of Telegram delivery).

Not established by the current evidence:

- General live-call responsiveness.
- Universal authenticated-browser portability or media playback.
- Six hours of unattended browser snapshot ageing.
- Large-project coding performance.
- Exactly-once effects in arbitrary external systems.
- Guaranteed push, alarm, Telegram, or Obsidian delivery.
- Future provider entitlement, rate-limit, or billing behavior.

## History

- 2026-10-11: Established durable coordinator, Telegram, Mac execution, reviewed memory, proactive scheduling, daily-planning, and native-companion evidence.
- 2026-10-13: Added bounded native/cloud coding, browser, subagent, and voice-note verification.
- 2026-10-14: Verified the configured primary model and direct response-style behavior, then replaced private deployment/account/device timelines with bounded public evidence for the first open-source commit.
- 2026-10-19: Verified the Claude subscription route locally and on the hosted coordinator.
- 2026-10-19: Diagnosed the stalled mail reviews, measured email cleaning, and added situation and brief test coverage.
- 2026-10-19: Traced daily-note failures to a lapsed Obsidian Sync subscription.
- 2026-11-23: Added authority tests, the capability manifest with a prompt-size limit, and the authority mutation check.
- 2026-11-23: Added hosted evidence for live page reads and web watches.
- 2026-11-30: Marked the Headless Sync and Obsidian Headless evidence as retired by the obsy vault move, and corrected the license note.
