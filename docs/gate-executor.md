# Gate executor

`packages/gate/src/internal/executor.ts` is an internal write execution API. It registers trusted adapters at gate startup, loads the stored schema-validated intent, checks its canonical hash and the owner's answer or rule that let it go, resolves its unique enabled pinned connector operation, and passes one immutable request to an injected gate-owned transport. There is no HTTP write proxy or browser endpoint here. The read proxy in #14 continues to refuse writes. Browser access through Tailscale Serve is tracked separately in #178 and #85.

## Request binding

`payload_hash` signs the canonical **whole intent**, such as `{"args":{"add":["work"],"messageIds":["msg-1"]},"kind":"email.label"}`. A provider body such as `{"provider_arguments":{"add":["work"],"messageIds":["msg-1"]}}` has a different shape and therefore a different hash. Comparing those two hashes would refuse every legitimate provider adapter.

A trusted `UpstreamWriter` implements `buildRequest(intent)` and `intentFromRequest(request)`. The executor copies method, URL and canonical body bytes into a frozen snapshot, reconstructs an intent from those exact values, schema-validates it, and compares its canonical hash to the approved intent hash. The decoder must validate all method, URL and provider arguments that affect intent semantics. A wrong body, target route or verb therefore fails before transport. Both adapter methods belong to the trusted gate registration boundary; a malicious adapter implementing both dishonestly is outside this check's protection. Connector/model output cannot register writers.

`WriteTransport` receives the trusted connector, operation and intent kind alongside exact request bytes and an idempotency key. The executor independently checks the host methods and path prefixes and requires exactly one matching pinned write route for the resolved operation. It rejects ambiguous routes, traversal and encoded delimiters, and rebuilds the HTTPS destination from the pinned host and path template with escaped dynamic values. The gate-owned transport must inject credentials from the vault, disable redirects, bound upstream work, sanitize results and handle revoked grants. Tokens and caller-controlled headers are absent from the writer contract. Actual provider adapters and credential-backed write transports are part of connector issues #20–#23; this module accepts their internal port without exposing a generic external-write endpoint. A uniquely pinned enabled write operation and a non-open connector are required immediately before dispatch, including undo.

## What may run

`runProblem` in `packages/gate/src/internal/decisions/run.ts` has the last word before a write is sent (ADR 0023). A step may have waited for days, so nothing is taken over from when it was proposed.

- **A step that waited** needs the owner's yes to exactly this payload hash, as strong as its kind needs now: a signed `approvals` row from a credential that is not revoked, or a `tap_approvals` row. A tap counts only where `confirmFor(kind, flagged)` in `@eido/schemas` says "tap", worked out again here, and never for a change that was altered and put up again. Otherwise the answer is `missing_approval`.
- **A step nobody was asked about** needs a kind that `KIND_ACCESS` lets this party run unasked. An email also needs the audit row of the rule that let that exact email go.
- **The access rules in force now** decide once more. When they no longer allow the step at all, it is failed as `closed`, whatever the owner had approved. When they now ask about a step nobody was asked about, it is refused as `asks_now`.
- **While the rules cannot be read**, because the Keychain is locked, the answer is `connector_unavailable`. Nothing runs and nothing that waits is dropped.

A proposal that waits and that the rules no longer allow leaves the queue as `rejected` with the reason `closed` as soon as the owner's change is stored. It is checked again when a card is answered.

## A tap

`POST /api/gate/intents/:id/tap` with `{}` (session tier) approves one waiting intent of a kind a tap is enough for, and runs it. The reply is the same `GateDecisionResult` as for a signed decision. A kind that needs the passkey, flagged material outside to-dos, or a change that was altered and put up again (ADR 0024) answers 403, and the caller cannot say which it is: the gate looks at the stored row.

`POST /api/gate/intents/tap` (session tier) takes 1 to 50 items, each an intent id and the hash of the payload the owner was shown, and approves them together, for steps a tap is enough for. It is all or nothing, as the signed batch below: one that is not pending, was changed, is closed by the rules or needs the passkey is named in the reply, and nothing is approved. Then they run in order, and the reply is the batch's `GateBatchDecisionResult`.

A tap writes a `tap_approvals` row with the payload hash and never an `approvals` row, so nothing can read it as a signature. Like a signature it keeps a copy of what was approved, in `approved_payloads` (ADR 0024).

## Durable outcomes and undo

`execution_attempts` permanently claims `(intent_id, direction)` before the asynchronous call. Concurrent callers, independent database handles and restarted processes cannot initiate a second attempt. Completed calls replay the audit-bound recorded result. A claim with no completed result returns `outcome_unresolved`: the upstream may already have accepted the call. The executor never releases the claim or retries an uncertain outcome. This is an at-most-one-attempt guarantee, not an atomic transaction between SQLite and an external service. An operator must reconcile uncertain upstream outcomes before a new intent is proposed. The execute key is the intent id; undo uses `<intent id>:undo`. A provider transport sends that key using the provider's supported idempotency mechanism.

After success, one SQLite transaction records the upstream reference, result, inverse and append-only audit reference and moves the intent to `executed`. Automatic actions, and every kind a tap approves however it ran, can record a schema-valid inverse; so can moving a file to Eido Trash. Other steps the owner signed record none. The inverse and result are hashed together in the immutable execution audit entry and checked before replay or undo. Undo only permits steps that recorded an inverse, takes a tap (the session), and refuses send, forward, reply, trash and delete inverses. It uses the same request binding, claim and call path, preserves `executed`, and adds an `undone` history entry. Successful undo has its own recorded result so it also replays without a second call. Failures and refusals record reason codes and hashes, never payloads or upstream error text.

A Things inverse is the gate's own `ThingsRestore` (`things/things-undo.ts`, ADR 0019 decision 6), built from a read before and after the write and bound to the change's kind and returned id. An Undo reads the item again and takes each part (title, notes, tags, deadline, place, project, status) on its own: one that still reads as eido left it is put back, and any other is named in the answer with what stood there before (`notPutBack`). `restore-item.applescript` then writes only while the item is as the gate just read it. When no part can be put back, or the item cannot be read, nothing is written, the Undo is refused as `item_changed` or `item_unreadable`, and its claim is released, so it can be asked again. An update that names a title, notes or tags does not run while the old ones cannot be read, or are too long to keep (20,000 characters): it fails as `old_text_not_kept`. Its Undo in "What eido did" is offered exactly when such an inverse is stored.

A run is several changes in a row that one party made without asking. "What eido did" shows it as one line with one Undo, which sends `POST /api/gate/executions/undo` (session tier) with up to 200 intent ids. The gate takes each change back through the same path as a single undo, newest first, and one that cannot be undone does not stop the rest. The reply (`GateUndoRunResult`) says for each id whether it is `undone`, was `already_undone`, `cannot` be (it recorded no inverse, or was changed since), could not be tried (`unavailable`), may have been (`unknown`) or is still `running` after 20 seconds.

## Approving several at once

`POST /api/gate/approvals/batch/decision` (`GateBatchDecisionRequest`: 2 to 10 `{intentId, nonce}` items and one assertion) approves every item or none with the passkey (ADR 0019 decision 8). It is for steps that need one, and may hold others beside them. The challenge is built by `batchApprovalChallenge` in `webauthn.ts`, with shared vectors in `packages/schemas/vectors/approval-batch-challenge-vectors.json`; the eligible kinds, worked out from `KIND_ACCESS` in `batch-kinds.ts`, are the ones in the areas to-dos and calendar that the remote assistant has a tool for. A refusal answers `batch_refused` with a `reason` and, when one item caused it, its `intentId` (403 for `signature`, 409 otherwise; 404 `not_found` for an unknown intent). Each approved intent gets its own `approvals` row holding the shared signature, its own spent nonce and its own payload hash, so the executor's checks apply to it unchanged.

After the commit the gate reserves every item as executing, then runs them in order. The reply (`GateBatchDecisionResult`) carries an `execution` per item; any not finished within 20 seconds is `running`, and the gate carries on. A retry of a reserved item answers 409.

## Writes that did not run

Approving an intent runs it at once, and the decision reply (`GateDecisionResult`) carries an optional `execution` outcome: `executed`; `refused`, nothing was sent and the approval stands (for example `session_unavailable` while the session bridge is down); `failed`, the intent is now `failed`; or `unknown`, the write may have been sent and will never run again (`outcome_unknown`, `outcome_unresolved`, or `changed_during_execution`, where the call had returned before the stored intent was found changed).

A `refused` write is run again by a signed-in phone with `POST /api/gate/executions/:id/retry` and `{}`. The reply is `GateRetryResult` (`id`, `execution`). The intent must be `approved` (409 otherwise, 404 if unknown), a retry of an intent whose approval or earlier retry is still executing answers 409, and the executor re-checks the approval, the pin and every other rule: a retry adds no authority. A write that ran without asking has no approval, so the gate reads the access rules again for the party that proposed it: when they no longer let it run without asking, the retry answers 409 `tier_changed` and nothing runs; while its connector is switched off it answers `refused`. A write that was sent and has no recorded result answers `unknown` and is never sent twice; the owner reconciles it upstream.

A decision, a batch and a retry first give a connector whose breaker is open the read it is due (`connector-recheck.ts`, wired in `main.ts` for the phone routes only). It is the connector's own health probe, admitted by the same `beginConnectorRead` as any read, so it runs only once the wait after the last failure is over, one at a time, and never for a connector that is off or drifted. Its result is recorded like any read's and audited as `connector.rechecked` with a hash of the outcome. The approval waits for it at most 10 seconds and is then executed as before: the executor still requires a connector that is not open right before it sends, so a failed or slow read ends in `connector_unavailable` and the approval stands. Nothing is queued to run later, and writes that run without asking do not trigger it.

An `unknown` write is settled by the owner with `POST /api/gate/executions/:id/resolve` and `{ "happened": boolean }` (signed-in session only, no new approval). The reply is `GateResolveResult` (`id`, `state`). `happened: true` moves the intent to `executed`; `happened: false` moves it to `failed`. Each answer appends one `intent.transition` audit row (actor `approver`, hashes and ids only) with the reason `owner_resolved_happened` or `owner_resolved_not_happened`. Nothing is sent: the execution claim stays, so the write is never run again and the helper's idempotency journal is never asked a second time. No `executions` row is written, because the gate holds no upstream result, so a resolved write has no Undo. Only an `approved` intent that holds a claim and no result can be resolved; anything else, a write still running and a second answer all get 409 `outcome_not_unknown` (404 if the intent is unknown). On "What eido did" an unknown row carries "It happened" and "It didn't"; after an answer the page reads the list again, so an answer whose reply was lost shows as settled once the row has left the list. A `changed_during_execution` row takes no answer, since its intent is already `failed`. A write the owner said did not happen leaves the "Did not run" list.

The writes that did not run are listed by `GET /api/gate/executions/not-run` (`GateNotRunList`): read-only, signed-in session only, no approval. Each item names the intent `id`, its `kind`, the `connector` it goes through when that is known, the `outcome` (`refused`, `failed` or `unknown`, by the same rule as the decision reply), the refusal or failure `code` and when (`at`). A to-do, reminder or event also has the `title` in its payload and the `thingsTodoId` it is about, as in the pending list, so the owner knows which one to look for; one whose stored payload is no longer what was approved, whenever it was altered, is named by the approved copy, or not at all. It lists an `approval`-tier intent that is `approved` or `failed` and whose newest executor audit row is not a success, and an `auto`-tier one the same way when that row is at most seven days old, newest first, capped at 500. A write the gate stopped in the middle of (its newest row is `execute.started` and it is not running) is listed as `outcome_unresolved`. It reads that row straight from the audit log, so it does not depend on the audit route's paging, and an intent that later executed is not listed. An approval the executor never reached is listed too, unless it is running: `not_started` (`refused`, retryable) when the gate stopped before claiming it, `outcome_unresolved` (`unknown`) when it was claimed and no result was recorded. An altered write leaves the list when it is discarded, or when the approval of its resend is decided. The web "What eido did" "Did not run" section reads it.

The owner is also told by push (`docs/push-reliability.md`). A decision or a retry sends one alert when its write did not run, and a batch sends one for all of its writes when the last has finished, with the outcome that most needs the owner (`unknown`, then `failed`, then `refused`). A write that runs without asking has nobody waiting for its reply, so `main.ts` hands the data plane and the assistant an `execute` that reports it (`executeUnasked` in `phone/approvals.ts`).

Gmail draft discard is a separate proposal, not Undo. A signed-in phone can send `POST /api/gate/executions/:id/discard-draft` with `{}`, naming the successful draft intent. The gate checks the stored payload hash and audit-bound execution receipt, then derives an `email.trash` proposal for the receipt's Gmail **message** id, never the draft id or a caller-supplied target. A 201 response uses `GateProposeResult` (`id`, `tier: "approval"`, `state: "pending"`); creation makes no upstream call. The existing nonce and decision routes collect a fresh signed approval before the executor moves the message to Trash. Missing, malformed or changed receipts, and rules under which eido may only look at email, return 409. No permanent-delete endpoint or automatic draft inverse is used. Callers must reconcile an uncertain proposal response in the approval queue before proposing another discard.

## Altered after it was approved

A write whose stored intent no longer matches what was approved is stopped before it is claimed: `alert.hash_mismatch`, and the intent is `failed`. When an earlier run already holds the claim the alert is logged and the write stays `outcome_unresolved`, since its call may have gone out. The gate keeps the exact payload each approval covered (`approved_payloads`, ADR 0024), and a signed-in phone has three routes, all under `/api/gate/executions/:id/altered`:

- `GET` answers `GateAlteredApproval`: `approved` (the copy, only when its recomputed hash is the one in the approval and in that approval's audit row), `became` (the stored payload, whatever it holds now), each at most 200,000 characters with `cut` when there is more, `approvedAt`, `stoppedAt`, and `resend`: `available`, `resent` (with `next`), `no_copy`, `copy_changed`, `may_have_run` or `already_again`.
- `POST .../resend` with `{}` proposes the copy as a new pending intent and answers with its `GatePrepareApproval`. Nothing is sent: the device signs it through the ordinary decision route. Policy runs again, a text's conversation is checked again (503 without the Messages reader), and the new intent always waits for a passkey. Asked again, it answers with the same intent and a fresh nonce; once that is decided, 409. When the same change was asked for again while the new intent waited, approving it answers 409 and lets it go, and an approved one fails as `already_again` before anything is sent.
- `POST .../discard` with `{}` settles it without sending, deletes the copy and rejects a new intent that still waits (`GateAlteredDiscarded`). It also works after that one was turned down; once it was approved or reworded the answer is 409 `already_decided`.

An intent that was not stopped this way, or was discarded, answers 409 `already_decided`; an unknown one 404. Each step is in the audit log with ids and hashes only: `altered.resend_proposed`, `altered.discarded`, and `altered.resend_refused.<code>` or `altered.discard_refused.<code>`. No data-plane, control or assistant route serves any of this.

## Settled proposals

A pending intent whose to-do or reminder is already as it asks is withdrawn: `pending` to `rejected`, actor `system`, with the reason `todo_completed`, `todo_canceled` or `reminder_completed` (`packages/gate/src/internal/settled.ts`). It uses the same conditional update as every decision (`decidePending`), so an approval and a withdrawal cannot both win, and it never reaches the executor. The evidence is only what Things answered when the gate asked it for that one to-do by id, as one whole row, or what the Eido Helper listed for reminders. A Things list is never evidence: its rows hold the text of other to-dos, which could be made to look like one. Core and the assistant can start a read but cannot say what it found, and no route takes a withdrawal. An intent whose current nonce is less than ten minutes old is skipped, because preparing a card issues that nonce. The assistant's proposal status says `rejected` with no reason.

## Request keys

A caller that loses an answer cannot know whether its proposal was stored. So it names a proposal before the first try, and sends the same request with the same name again (`packages/gate/src/internal/request-keys.ts`). One key means one proposal and at most one run:

- **The same request:** the answer is that proposal as it is now, at any point of its life. Nothing is stored and nothing runs. After the owner's edit, or once they put it up again, the answer is about the one it became.
- **A different request:** refused as `key_reused`, and nothing is stored.
- **A request that was refused** and stored nothing leaves its key free.

Keys belong to the party that made them up. A key is stored in the transaction that stores its proposal, with a hash of what was asked for, and is never changed or freed. Every proposing tool of the assistant requires `request_key` (`packages/gate/src/internal/assistant/request-key.ts`): it is checked before the tool reads anything, and a repeat costs none of the tool's own hourly calls. Core may send `requestKey` with `POST /intents`: a repeat answers 200 with `GateProposeResult`, another request 409. Triage names each card by its event.

## Lifetimes

A proposal answers a moment, so it waits only so long. `KIND_LIFETIME` in `packages/schemas/src/lifetimes.ts` is the one table:

| What                                        | Lapses                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------ |
| A reply or a text                           | after 2 days, or once someone writes in the conversation                 |
| Other mail                                  | after 7 days                                                             |
| A calendar event                            | when it begins; after 14 days where the gate cannot tell or it had begun |
| A to-do, a reminder or a file               | after 14 days                                                            |
| A detail to confirm                         | after 30 days                                                            |
| Anything approved that has not begun to run | a day after the approval, or at its own time if that is sooner           |

The time is worked out from the stored proposal each time and never stored, so proposals from before lifetimes follow it too. For a change to an event, the start as it was when the change was proposed counts as well (`intents.event_start`).

A waiting proposal that lapses goes `pending` to `rejected`, and an approved one `approved` to `failed`, both by `system` with a reason: `lapsed_waited`, `lapsed_event_began`, `lapsed_moved_on` or `lapsed_approval_old`. A write that a run has claimed never lapses, since its call may have gone out. The gate checks when a card is prepared, signed, tapped, edited or listed, once more before a write runs, and every minute (`lapse-sweep.ts`). A signature that comes too late answers 409 `lapsed`. There is no ten-minute hold: a change whose time is up must not be signed. No route lets a proposal go on a caller's word.

`GET /api/gate/approvals` lists what lapsed in the last three days as `lapsed`. `POST /api/gate/approvals/:id/again` with `{}` (a signed-in session) puts one up as a new proposal with the same payload and answers with its `GatePrepareApproval`. Nothing runs: it always waits, policy runs on it again, and a text's conversation is checked again. One whose event has begun answers 409 `lapsed`.

### A conversation that moved on

A proposed reply (`email.reply`, `messages.send`) answers the conversation as it stood. When anyone, the owner included, wrote there after the intent was created, it lapses with the reason `lapsed_moved_on` (`packages/gate/src/internal/conversation.ts`). Drafts, Trash and spam do not count. Only the gate decides this, from its own reads through the connector the reply would go out through:

- **Gmail:** the message's thread, in the `minimal` format, which holds no body.
- **Proton Bridge:** the References and In-Reply-To headers of newer messages in the search folders (`EIDO_BRIDGE_SEARCH_FOLDERS`) and Sent.
- **Messages:** the newest 50 messages of that conversation, while it is on the signed allowlist.

A waiting reply is withdrawn, `pending` to `rejected` by `system`. `lapse-sweep.ts` looks when the gate starts and every five minutes, and opening the card looks too. An approved reply is looked at once more right before its write is claimed, and fails if the conversation moved on. A conversation that cannot be read settles nothing: what waits stays, and an approved reply is refused as `connector_unavailable` with its approval kept.

## After a restore

A restored control database stands where it stood when the backup was made, so a change that ran since then would wait again. The backup marks its copy of that file (`application_id`), and a gate that opens a marked file first lets go of everything that waits or was approved and had not begun to run, with the reason `restored`, and ends all sessions (`packages/gate/src/internal/restored.ts`). Then it takes the mark off. Nothing offers these again, because nothing on the Mac can say whether they ran.

## A mail service that was not reached

A write to Gmail or Proton Bridge whose connection never opened sent nothing. The claim is given back and the answer is `connector_unavailable`, so the approval stands and Retry runs it, for a day. Once one change of several was taken, or a connection that was open broke, this does not hold: the write failed, or its outcome is unknown.

## Proactive intents

The gate picks an intent's tier from the access rules and the guards in `policy.ts` (ADR 0023), then applies its origin. An intent proposed with `origin: "proactive"` (one the assistant raised on its own, for example from triage) whose tier resolves to `auto` is raised to `approval`: it is stored `pending` and reaches the owner as a card, and the executor refuses it until the owner approved it, with a tap or the passkey as its kind needs. The owner asked for a `reactive` or `task` intent, so those keep their `auto` tier. `forbidden` stays `forbidden`, and a tier is never lowered. The raise is `escalateProactive` in `packages/gate/src/internal/policy.ts`, applied in `propose` and `editIntent`. It only tightens; the access rules do not change.

The raise is audited as one `intent.tier_escalated` row by actor `policy`, between `intent.proposed` and the transition to `pending`. Its detail is a hash of the old and new tier, the reason, the payload hash and the origin; no payload body enters the log.
