---
title: Personal assistant architecture
aliases: [assistant architecture, Pi Durable candidate]
updated: 2026-11-30
---

## Current

### Purpose and implementation boundary

Build a personal assistant that understands intent, acts on it, and follows through. An infrastructure migration alone is not success. The intended experience is natural conversation, direct useful actions, few unnecessary questions, corrections to existing work, and truthful automatic completion delivery. [Interaction quality](concepts/interaction-quality.md) defines these requirements.

The repository implements a persistent Pi coordinator, text reminders, authenticated Telegram/control interfaces, native iPhone and Mac apps, a private Mac executor, read access to the owner's T3 Code machines (with a tailnet bridge), cloud machines, and independent subscription OAuth. Bounded local and hosted reference scenarios have exercised the major paths; operator endpoints and identifiers remain private. Browser refresh is requested-only and encrypted, and public-page checks do not establish arbitrary-site login portability. [Assistant runtime](subsystems/assistant-runtime.md) owns the implemented contract; [core verification](learning/assistant-core-verification.md) owns anonymized evidence and limits.

### Major relationships

- One assistant owns the request and outcome. The implemented coordinator hosts Pi Durable through Cloudflare PiHarness in one owner-scoped Durable Object.
- Proactive follow-through uses the same lifecycle queue for 15-minute reviews, custom deadlines, and linked-job completion events. New installations start paused and activation is explicit. [The runtime contract](subsystems/assistant-runtime.md#proactive-follow-through) separates operational commitments from personal memory.
- Read-only mail follow-through uses the same lifecycle queue for bounded Gmail history checks across one or more mailboxes and a separately owned review that triages mail and records an expiring [situation record](subsystems/assistant-runtime.md#situation-record). A daily [morning brief](subsystems/assistant-runtime.md#morning-brief) summarizes that record with the calendar and plan, and code-owned [default checks](subsystems/assistant-runtime.md#default-checks) send calendar heads-ups and due-soon nudges without model turns. It calls Gmail directly from the Worker, persists provider continuation before advancing the history cursor, and keeps sender, subject, excerpts, summaries, and owner-action state in private Durable Object SQLite. It uses no Worker Cron Trigger, Pub/Sub resource, or always-running container. The [mail contract](subsystems/assistant-runtime.md#read-only-mail-follow-through) owns bootstrap bounds, notification policy, and unavailable mutations.
- Daily-note preparation uses that scheduler. Notes are read and written in the owner's obsy vault through an R2 binding from the Assistant Durable Object, with no container. It is not a coding executor. The [daily-planning contract](subsystems/assistant-runtime.md#daily-note-preparation) owns scoped inputs, direct journal edits, concurrency limits, and the configurable local schedule.
- Telegram supplies conversation through an HTTPS webhook. The native SwiftUI apps in `ios/` share that conversation: the phone app (`Umpi`, with its widgets) supplies chat, voice, composed workflows, protected approvals, and acknowledged device effects, and the Mac app (`UmpiMac`, built from the same sources) supplies chat, voice, and a floating panel, without device effects. The [phone-companion contract](subsystems/phone-companion.md) owns synchronization, capabilities, and verification boundaries.
- The private [Mac executor](subsystems/mac-executor.md) uses outbound authenticated polling and version-bound command approval. Existing local tools remain useful; no replacement of unrelated harnesses is required.
- Approved coding uses a separate durable coding conversation with first-party Pi Durable coding tools. Model OAuth remains solely in the Assistant Durable Object. The opt-in Mac executor captures selected source, including uncommitted changes, into an owner-only private copy and returns a review patch without applying it to the original.
- Native Pi background subagents run focused assistant or coding work in separate owned conversations. They use the parent model, bounded role-specific tools, and durable report projection; the parent integrates and verifies. Coding children share the approved copy and deadline. Browser tasks keep one action owner.
- Cloud coding uses a separate `CodingWorker` container Durable Object and `CODING_ARCHIVE` R2 binding. Only unclaimed work with an exact owner-uploaded source and separate version-bound cloud approval is eligible. Claimed or uncertain Mac work never migrates on silence. [Coding tasks](subsystems/assistant-runtime.md#coding-tasks) owns the contract.
- T3 Code access is a remote MCP client in the coordinator. Umpi reads and, on the owner's request or approval, acts on threads on the owner's own machines; nothing of Umpi runs there. Machines served over Tailscale HTTPS are reached through `TailnetBridge`, an on-demand container Durable Object that joins the tailnet as an ephemeral device and forwards only to `*.ts.net` HTTPS hosts. The [T3 Code access decision](decisions/2026-11-03-t3-code-access.md) records why; [T3 Code threads](subsystems/assistant-runtime.md#t3-code-threads) owns the contract.
- Cloud machines are sessions that run T3 Code with the Pi agent in a `CloudMachine` container Durable Object, one container per session. Each is also a T3 Code machine, so the T3 tools and the app work with it. A machine saves its home folder to R2 and stops when idle, and its model calls go through Umpi's own login, so no model credential enters a container. [Cloud machines](subsystems/assistant-runtime.md#cloud-machines) owns the contract.
- Browser tasks use a separate durable conversation and independent native Aside lane. Cloud uses fixed, site-scoped encrypted snapshots in isolated Browser Run contexts, not the full Aside app or a coding container. [Browser access](subsystems/browser-access.md) owns approval, authentication, cleanup, and recovery limits; [portability evidence](learning/browser-session-portability.md) preserves anonymized authenticated-session results.

### Durable Objects and containers

This table describes implemented behavior, from `wrangler.jsonc` and the Worker classes. Every container class is a Durable Object that Cloudflare Containers starts on demand.

| Class | Kind | Instance type | Instance limit | Stops | Storage |
| --- | --- | --- | --- | --- | --- |
| `Assistant` | Durable Object, no container | Not applicable | One owner-scoped object | Hibernates when idle | Its own SQLite; the obsy vault through `OBSY_LIBRARY` |
| `CodingWorker` | Container (`containers/coding`) | `basic`: 1/4 vCPU, 1 GiB, 4 GB | 1 | 90 s after the last activity | `CODING_ARCHIVE` R2 |
| `BrowserWorker` | Durable Object that drives Browser Run, no container | Not applicable | Named per browser run | Closes its cloud browser session at the run's deadline or stop | Its own receipts; encrypted snapshots are in `BROWSER_ARCHIVE` R2, used by the coordinator |
| `TailnetBridge` | Container (`containers/tailnet`) | `lite`: 1/16 vCPU, 256 MiB, 2 GB | 1, shared by all tailnet machines | 5 idle minutes; each forwarded request has a time limit so an offline machine cannot hold it awake | None |
| `CloudMachine` | Container (`containers/cloud-machine`) | `standard-2`: 1 vCPU, 6 GiB, 12 GB | 6 awake, 24 machines in all | Saved to R2 and stopped when idle; a 3-hour timer is the safety net | Home folder in `CODING_ARCHIVE` under `cloud-machines/<id>/` |

`CloudMachine` is the only class that runs several containers at once. The six-machine limit is `CLOUD_MAX_AWAKE`; the 24-machine limit is `CLOUD_MAX_MACHINES` (`src/worker/cloud-machines.ts`).

Normal conversation and API-only work should remain container-free. Bound cloud jobs, obtain explicit authorization, and persist artifacts before shutdown. Do not hold a container while waiting for human input. See [Cloudflare Sandbox lifetime](https://developers.cloudflare.com/sandbox/concepts/lifetime/).

Linux cannot replace Xcode or other macOS-only work. A cloud executor cannot access unpushed files on a sleeping Mac; the owner must upload the selected source separately. Cloud coding has public dependency internet, but no account credentials, browser login, or macOS capabilities. Source selection excludes private configuration and common secret-bearing files; it is not data-loss prevention or a guarantee that arbitrary source contains no secrets. The owner must review uploads.

Mac coding copies protect the original workspace from automatic edits, not arbitrary native command effects. Native execution is not a filesystem sandbox, and deliberately detached services or external file/network effects are not contained or rolled back. Linux coding uses a real subreaper to stop and reap detached descendants. The [Mac executor](subsystems/mac-executor.md) and [coding evidence](learning/assistant-core-verification.md#coding-task-verification) distinguish these process boundaries.

### Messaging recommendation

The adapter uses Telegram HTTPS webhooks instead of a continuously polling messaging bridge. Ordinary bot messaging does not require Telegram Premium. Bot chats are not end-to-end-encrypted Secret Chats; HTTPS does not change that boundary. The [runtime contract](subsystems/assistant-runtime.md#telegram) defines admission and delivery behavior; [hosted operation](runbooks/local-development.md#hosted-operation) owns live routing and maintenance. See the [Telegram Bot API webhook interface](https://core.telegram.org/bots/api#setwebhook).


### Runtime and version constraints

The runtime choices have different capabilities:

| Component | Documented capability or limit | Integration consequence |
| --- | --- | --- |
| [Pi coding-agent CLI](https://github.com/earendil-works/pi) | Intentionally omits built-in subagents. | Do not assume CLI use supplies application delegation. |
| [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) | Concurrent conversations, forks, ownership, durable/background tasks, and official foreground/background subagent examples. It is experimental. | Native background delegation is integrated; [subagents](subsystems/assistant-runtime.md#subagents) owns application scope and result delivery. |
| [Cloudflare PiHarness](https://developers.cloudflare.com/agents/harnesses/pi/) | Beta. Queues input by default, steers after a tool round, and can detect background completion up to 30 seconds late. | Do not assume its defaults meet live interaction requirements. |
| [Cloudflare Agents SDK `subAgent()`](https://developers.cloudflare.com/agents/runtime/execution/sub-agents/) | Child-agent storage and RPC. | It is not automatically a Pi model-visible delegation tool. |

A coherent version set is pinned and exercised locally and on Cloudflare. [Assistant runtime](subsystems/assistant-runtime.md#pinned-runtime) owns those versions. Pi owns agent orchestration; Agents lifecycle jobs supply wakeups. [Decision models](subsystems/assistant-runtime.md#decision-models) on Workers AI answer yes/no, choice, and score questions and extract typed fields where a Claude turn would only decide or copy values; Claude also calls them as tools. Coding and browser work use separate durable conversations and restricted task profiles. Native [subagents](subsystems/assistant-runtime.md#subagents) support focused assistant/coding work; calls remain deferred. The [core decision](decisions/2026-10-11-persistent-core.md) preserves earlier reasoning; [coding tasks](subsystems/assistant-runtime.md#coding-tasks) and [browser access](subsystems/browser-access.md) own their current boundaries.

Permissions and approvals, messaging, personal tools, scheduling policy, cross-executor routing, delivery, and device integration remain application responsibilities. The model interprets intent; application code owns operational correctness. Retried admission IDs do not guarantee exactly-once external effects. Calls, messages, writes, and deployments each need explicit ownership and handling for uncertain outcomes. [Interaction quality](concepts/interaction-quality.md) defines task-state and reconciliation requirements.

The coordinator uses subscription-backed reasoning through an independent Umpi OAuth login, with Claude Opus 5.5 on the Claude subscription by default. An optional API key is used only while the subscription is at its limit; [model authentication](subsystems/model-auth.md) owns provider and billing-route rules. Voice-note transcription uses a separate subscription OAuth grant; general live calls remain optional and must meet the [voice retention criteria](concepts/interaction-quality.md#voice-retention-criteria).

### Cost assumptions

No new agent-platform subscription is a prerequisite. The estimates below assume an existing Workers Paid plan and exclude its base fee from incremental costs; a new installation must include that fee.

A stored future wake-up does not require an active Durable Object or container. Idle objects eligible for hibernation incur no duration charge; outstanding model/API work can keep an object billable for wall-clock time. Alarm invocations, database work, persisted storage, model usage, and any actual container execution still count toward their respective allowances. The 15-minute cadence means 96 scheduled checks per day, not 96 mandatory model turns. Account allowances are shared; no zero-cost guarantee follows from choosing alarms. See [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).
Web search is optional and uses Parallel's API, billed per request; a monthly budget in the coordinator keeps it within Parallel's free monthly credit by default. See [web search](subsystems/assistant-runtime.md#web-search).

Read-only mail checks are short Worker/Durable Object and Gmail API work. Bulk tabs are skipped without model turns, and a [decision model](subsystems/assistant-runtime.md#decision-models) on Workers AI skips other mail that is unlikely to need the owner, for well under a dollar a month at personal volume. Review batches are packed by size, so model usage scales with mail that may need the owner. The default 30-minute poll does not keep a process or container running and does not start a model turn when no candidate thread exists. Gmail API requests, Durable Object invocations/storage, useful triage model calls, and Telegram delivery still consume their respective quotas or allowances.

The chosen cloud coding allocation is one `basic` instance: 1/4 vCPU, 1 GiB RAM, and 4 GB disk. [Cloudflare's container pricing](https://developers.cloudflare.com/containers/platform/pricing/) (updated 2026-10-05) bills active CPU usage and provisioned memory/disk. Beyond all included allowances, one running hour at full allocated CPU adds at most $0.018 CPU + $0.009 memory + $0.001008 disk = **$0.028008 in compute charges** at these rates. This is not an all-in price or spending cap. Model subscription limits, Worker/Durable Object, R2, logs, and egress charges still apply, and allowances are shared with other usage.

Active container time includes waiting for model thinking. Coding activity refresh is bounded by the run deadline; human waiting ends in a retained checkpoint and stop, rather than an indefinitely running instance. See the [coding-task contract](subsystems/assistant-runtime.md#coding-tasks) for lifetime and completion requirements.

Two other container classes run at their own sizes, at the same published rates:

- `CloudMachine` is one `standard-2` instance for each awake machine: 1 vCPU, 6 GiB RAM, and 12 GB disk. One running hour at full allocated CPU adds at most $0.072 CPU + $0.054 memory + $0.003024 disk = **$0.129024 in compute charges**. With the limit of six awake machines, that is at most about $0.77 an hour. A saved machine is idle and costs only its R2 storage. Active time includes waiting for model thinking, so a machine stops only after two checks find no working thread and no model use for three minutes; see [cloud machines](subsystems/assistant-runtime.md#cloud-machines).
- `TailnetBridge` is one `lite` instance: 1/16 vCPU, 256 MiB RAM, and 2 GB disk. One running hour at full allocated CPU adds at most $0.0045 CPU + $0.00225 memory + $0.000504 disk = **$0.007254**. It runs only while Umpi reads or acts on a machine over Tailscale, and stops after five idle minutes.

The table below shows the `standard-2` rate for a month with unused included allowances and full 1-vCPU utilization. It illustrates one `CloudMachine` container; it is **not the coding allocation**, which stays `basic`:

| Monthly running time | Illustrative overage |
| --- | --- |
| 4 hours | $0 |
| 10 hours | About $0.59 |
| 30 hours | About $3.15 |

These are not all-in forecasts. Several awake machines add their running time together. Other account usage consumes shared allowances. Model, storage, Worker/Durable Object, and other charges can also apply. Source: [Cloudflare container pricing](https://developers.cloudflare.com/containers/platform/pricing/).

Browser-only fallback need not use a general-purpose container. Cloudflare Browser Run was exercised through a Worker in the [browser portability investigation](learning/browser-session-portability.md). The [published Workers Paid allowance](https://developers.cloudflare.com/browser-run/pricing/) is 10 browser hours per month and 10 concurrent browsers averaged monthly. Additional usage costs $0.09 per browser hour and $2 per additional averaged concurrent browser. Allowances are shared with other account usage; this is not a final bill.

Browser Run is the browser-only cloud provider. Bounded hosted-model public-page execution and owned-session destruction were observed; [integration evidence](learning/assistant-core-verification.md#browser-integration-verification) owns the limits. It does not replace coding containers or transfer the full Aside agent. No cloud browser is kept alive between tasks; an active browser remains allocated during model thinking and bounded shutdown. Mac polling, approved-request polling, Durable Object work, and encrypted R2 operations still consume shared allowances even without an active cloud browser.

## History

- 2026-10-10: Accepted a persistent cloud coordinator with Mac-first execution and explicit on-demand cloud authorization. The [execution-placement decision](decisions/2026-10-10-execution-placement.md) records the boundary.
- 2026-10-10: Isolated Browser Run experiments established bounded authenticated-session portability; see the anonymized [evidence and limits](learning/browser-session-portability.md).
- 2026-10-11: Implemented the durable text/action core, Telegram, approved Mac execution, proactive scheduling, reviewed context, and the native companion.
- 2026-10-13: Added daily preparation, private-copy coding, source-only cloud coding, separate browser lanes, and native background delegation.
- 2026-10-14: Removed private installation chronology and retained reusable architecture, evidence, and limits for public release.
- 2026-10-15: Added bounded read-only Gmail follow-through with durable page continuation, aggregate triage, separate OAuth, and owner controls.
- 2026-10-19: Moved primary reasoning from the ChatGPT subscription to Claude subscription OAuth without adding a runtime or container.
- 2026-10-19: Added the mail-derived situation record, multiple mailboxes, and the morning brief without new runtimes or containers.
- 2026-10-21: Moved daily notes from the VaultSync container to the obsy vault over an R2 binding, then removed the container.
- 2026-10-30: Added the nightly run: daily digests and a code-built anchored summary replace each day's conversation history without a summarizing model call.
- 2026-10-30: Added decision models on Workers AI to the harness for yes/no, choice, and score answers without a Claude turn; mail is the first caller.
- 2026-11-03: Umpi reads T3 Code threads on the owner's machines as a remote MCP client through T3 Connect; nothing runs on those machines. An on-demand tailnet bridge container reaches machines served over Tailscale HTTPS. The [T3 Code access decision](decisions/2026-11-03-t3-code-access.md) records why.
- 2026-11-04: Added cloud machines: a container per coding session with T3 Code and Pi, whose model calls go through Umpi's own login; they sleep and save to R2 when idle. See [cloud machines](subsystems/assistant-runtime.md#cloud-machines).
- 2026-11-30: Added the Durable Object and container table and the `CloudMachine` (`standard-2`) and `TailnetBridge` (`lite`) cost figures, which were implemented but missing from `Current`. The `standard-2` table is now labelled as the cloud-machine illustration, not as a coding option.
