# 0012: Inference is local by default; a remote provider only for owner-assigned buckets

Status: accepted (#1053). Not built: epic #1054. Every decision below is owner-reversible by amending this ADR; none is a claim about shipped code.
Amended last by ADR 0023 (the end of this page).
Related: ADR 0001, 0003, 0005; #281 (fence), #304 (sensitivity), #471 (outbound allowlist), #306 and #303 (Apple).

## Context

The owner wants to choose, per kind of task, whether the local model or a remote vendor answers, for work that is not privacy sensitive. Today nothing can leave: `loopbackBaseUrl` (`packages/core/src/inference/client.ts`) refuses any non-loopback host and "Inference is local" is an invariant. Every model call goes through one `ModelClient` on the inference queue (`packages/core/src/inference/queue.ts`). The call sites today:

| Task kind                  | Call site and lane                                                              | What the prompt holds                                                           | Remote                             |
| -------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------- |
| `ask.plan`                 | `ask/ask.ts` step 1, foreground                                                 | today's date and the owner's typed question                                     | candidate                          |
| `ask.answer`               | `ask/ask.ts` step 2, foreground                                                 | context pack: mail, documents, digests, history                                 | local only: fenced material        |
| `conversation.compact`     | `conversation/compact.ts`, foreground (Ask) or background (digest)              | earlier turns, including answers built from material                            | local only: derived from material  |
| `digest.summarize`         | `digest/build.ts`, `runBatched`, background                                     | mail threads                                                                    | local only: mail                   |
| `extraction.fields`        | `extraction/pipeline.ts` through `queuedModelClient`, background                | document and attachment passages                                                | local only: files                  |
| `extraction.document_type` | `extraction/document-type.ts`, background                                       | document text                                                                   | local only: files                  |
| `propose.intents`          | `propose/propose.ts`, foreground; reply drafts (`api/reply-draft-route.ts`) too | owner's text, context pack, calendar, to-dos, reminders                         | local only: calendar and mail      |
| `propose.sensitivity`      | `propose/sensitivity.ts`, from the Things and Apple facades                     | the text of a proposed write                                                    | local only: it is the guard (#304) |
| `choice.resolve`           | `choice/choose.ts`, foreground, from `propose/propose.ts` (mail connector)      | request text, option labels, email recipients, subject                          | local only: mail                   |
| `reply.prepare`            | `prepared/prepare.ts`, background                                               | the owner's mail thread or text conversation, related mail, documents and texts | local only: mail and messages      |

Triage and the brief call no model. The eval runners (`eval/`) use fixtures and stay local.

## Decision

1. **Invariant.** `AGENTS.md` now reads: "Inference is local by default. A request reaches a remote model only through the gate, for a task kind on the remote-eligible list in code, under an assignment the owner signed; mail, calendar, file and finance content and any fenced material never leave the Mac (ADR 0012; the path is built, and with no signed assignment every request runs on the local model)." The parenthesis said "not built yet" until the queue in core was built over the routed client (#1065).
2. **Remote-eligible list.** A constant in the gate names the task kinds that may go remote. It starts as `ask.plan` only. Adding a kind is a code change with its own issue and review; no configuration, bucket or signed policy can add one.
3. **Buckets.** A bucket is `{ name, kinds, maxInputTokens?, provider, escalateTo? }` (`escalateTo` is the escalation amendment below), where `provider` is `"local"`, `"apple-on-device"` or `{ vendor, model }`. The ordered bucket list is evaluated first match wins; no match means local. A filter can only narrow. The filter vocabulary is `maxInputTokens` alone: sensitivity is a fixed deny (5), not an owner setting, and a `source` filter has nothing to select while material cannot leave.
4. **Storage and editing.** The bucket list is gate control state: a signed `policy.set` with target `inference-routes`, stored and anchored like the sensitivity overlay (`packages/gate/src/internal/sensitivity.ts`, ADR 0005). Only the owner's passkey creates or changes it; a change replaces the whole list. Core reads the approved list from the gate's data-plane socket and holds no copy that outlives a request. The owner edits the list on Admin → Inference ([design](https://claude.ai/artifact/Ge1aEALd5zZvNEGPQZmC5u): boards `admin-inference-desktop`, `admin-inference-phone`, `InferenceBucketCard` and the spec board `screen-admin-inference`); with no signed list everything stays local.
5. **Deny that no bucket overrides.** Checked twice, and either check refusing means the request runs locally:
   - Core: the remote provider accepts only requests whose every message is a plain string. A request with a fenced block (`PromptPart`, #281) is refused before it is serialised, so no connector material can be sent. Vendor APIs take strings, so the token-level fence could not protect it anyway.
   - Gate: the proxy checks the kind against the list in (2), the signed assignment, a per-kind size limit in code (`ask.plan`: 4 KiB of user text) and rate limit (`ask.plan`: 60 an hour), and runs `isDeterministicSensitive` over the outgoing text (addresses, phone numbers, long digit runs, health, legal and money terms). A match stays local.
   - Residual risk: the gate cannot prove a short string holds no private fact. A compromised core could leak at most the per-kind size times the rate limit, and each call is audited.
6. **Credentials and egress.** Vendor API keys live in the gate's vault, set by the signed secret ceremony (#661). Core calls `POST /inference/remote` on the data-plane socket with `{ kind, system, messages, jsonSchema?, maxTokens? }`; the gate adds the key and calls the vendor with `fetch`. One host per vendor: `api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com`, declared in `@eido/schemas` and added to the pf allowlist by `infra/host/egress.ts` (#471). A remote call is not an external write: it changes nothing outside. The signed assignment is its standing approval, so no approval per call.
7. **Audit.** One audit-chain row per remote call, `inference.remote`, whose detail holds: task kind, bucket name, vendor, model, SHA-256 of the request and of the reply, input and output token counts, start time, duration, outcome. No prompt or reply text is stored or logged by the gate.
8. **Provider interface.** `InferenceRequest` gains a required `kind`. `createRoutedClient({ local, remote, routes })` returns a `ModelClient`, so the queue and every caller keep `client.complete(request)`; the only caller change is naming its kind. `loopbackBaseUrl` stays and still guards the local provider. A remote refusal, error or timeout falls back to the local provider; remote is never required. A remote reply is model output: parsed by the caller's schema, never trusted.
9. **Vendors.** Three, from their own documentation read on 2026-12-06:
   - Anthropic API: no training on inputs or outputs by default; deleted within 30 days; flagged content kept up to 2 years ([retention](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data), [training](https://privacy.claude.com/en/articles/7996868-is-my-data-used-for-model-training)).
   - OpenAI API, Chat Completions only (the Responses API stores state for 30 days by default): no training by default; abuse-monitoring logs up to 30 days ([your data](https://developers.openai.com/api/docs/guides/your-data)).
   - Unverified for both: whether a person reads flagged prompts on a standard account. Zero data retention needs each vendor's approval and is not assumed.
   - Gemini API, paid tier only (a Cloud project with active billing; owner decision 2026-12-06, reversing the first draft's exclusion): no training on prompts or responses; logged "for a limited period of time" for abuse detection and legal disclosure, with no number of days stated; human review is described only for the unpaid tier, which trains on and lets reviewers read input ([terms](https://aistudio.google.com/docs/terms)). The gate cannot see which tier a key is on, so the key ceremony tells the owner to use a billing-enabled key. The retention period is the one fact Google leaves open; the owner accepts it.

## Amendment: Headroom in front of the vendors (#1056)

A bucket's provider may be `{ vendor, model, headroomProxy? }`. When `headroomProxy` is true, the gate sends the vendor request to Headroom (a local compression proxy, default `127.0.0.1:8787` or a Unix socket) instead of to the vendor, and Headroom forwards it. This amends decisions 6 and 7.

- **New trust edge (6).** The vendor key header and the prompt text pass through a local process outside the gate. The gate does not own it, start it or hold its code to the gate's dependency allowlist. It is reached over loopback or a Unix socket only; the gate refuses to start with any other address. The edge is opt-in per bucket, in the owner-signed list, and off by default.
- **Egress (6).** Headroom's own outbound calls go to the same three vendor hosts. They are on the gate user's pf allowlist, and the default Headroom port is allowed on loopback (`infra/host/egress.ts`). A Headroom run as another user is not limited by that anchor.
- **Compression changes what the vendor sees (6).** The checks (kind, assignment, size, token limit, rate, `isDeterministicSensitive`) run on the original text before compression, and the request hash in the audit is of the original. The text the vendor receives is Headroom's rewrite of it, which the gate cannot inspect, and it is not hashed.
- **Fallback (6).** When Headroom is unreachable, or the reply holds a retrieval marker the gate cannot resolve, the gate sends the request directly with the same checks and the audit says so. A Headroom that took the request and then timed out or answered with an error is not retried directly, since the vendor may already have been billed. A fallback after a marker means the vendor may have received the request twice.
- **Retrieval (6).** Headroom may put a marker (`<<ccr:HASH,...>>`) in a reply in place of text it compressed. The gate fetches the original with `GET /v1/retrieve/{hash}` on the same loopback address, at most 8 distinct hashes per call, and substitutes it only when it is text the gate itself sent in that request. A hash the gate did not send, a failed fetch or a Unix socket (Headroom answers retrieval to a loopback TCP peer only) means the marker is unresolved and the request is resent directly. HTTP only: no MCP, no streaming, no new dependency.
- **Audit (7).** The `inference.remote` row gains `headroom` (`off`, `used` or `unavailable`) and `headroomRetrievals` (a count, never the hashes or the text).
- **Per-vendor support.** Headroom 0.45.0 has routes for Anthropic, OpenAI and Gemini, so the gate refuses none. Its inline marker resolution (`--ccr-inline-resolve`) covers Anthropic and OpenAI only.
- **Not changed.** The gate never starts, stops or configures Headroom. With `headroomProxy` unset, nothing changes.

## Amendment: escalation chains (#1129, #1130)

A bucket may set `escalateTo`, an array of 0 to 2 providers, each shaped like `provider` (`"local"`, `"apple-on-device"` or `{ vendor, model, headroomProxy? }`). The bucket's `provider` is the first step and `escalateTo` the steps after it. This amends decisions 3 and 8; decision 8's fallback to local becomes the last step of the chain.

- **Triggers.** The router moves to the next step when a step: errors, times out, refuses, returns an empty reply, returns a reply that is not valid JSON, or returns a reply that fails the request's own schema. Each trigger is a failure of that step only; the next step gets the same request.
- **Local is always last.** After the final listed step, the local llama.cpp provider answers. It is implicit and cannot be removed, so a chain never ends in a refusal the owner did not choose. A chain that already ends on `"local"` does not call it twice.
- **Caller abort.** An abort by the caller is rethrown and never escalates: it is not a failure of the step.
- **Vendor steps are eligible-only.** The gate applies decision 2 to every provider of a bucket, `provider` and each `escalateTo` step alike: a vendor step on a kind outside `REMOTE_ELIGIBLE_KINDS` makes the whole list unpreparable and unstorable. The list stays `["ask.plan"]`; an escalation chain cannot send any other kind to a vendor. Decision 5's checks (fence, size, rate, `isDeterministicSensitive`) run on every vendor step, and each vendor call is audited as in decision 7.
- **Addressing a step (#1136).** `POST /inference/remote` takes an optional `step`, 0 to 2: 0 (or omitted) is the bucket's `provider`, n is `escalateTo[n - 1]`. The gate resolves the vendor itself from the first bucket that matches the kind and token filter, and core names the vendor it found at that step in `vendor`: when the gate finds another one there, because it counted the size differently or the list changed in between, it refuses as `no_assignment` and core goes on to its next step, so a question the owner agreed to send to one vendor never reaches another. Core never names a model. Every step passes the same checks as step 0 (eligible kind, signed assignment, vendor key, size, rate, `isDeterministicSensitive`), and each is audited with the vendor it reached. A step the bucket lacks, or one that is `"local"` or `"apple-on-device"`, is refused as `no_assignment` and nothing is sent.
- **Limits.** At most 16 buckets and 2 escalation steps, in the schema and in `MAX_BUCKETS` and `MAX_ESCALATION_STEPS` in the gate.
- **Capabilities read.** `GET /inference/capabilities` on the phone listener (session) returns `{ remoteEligibleKinds, vendors, keys: [{ vendor, set }], maxBuckets, maxEscalationSteps }` so the settings page offers only what the gate would accept. `keys` says whether a vendor has a key in the vault and never carries one; an unreadable vault (locked keychain) answers 503, not "no key".
- **Apple context.** One budget, 8,192 tokens (`APPLE_CONTEXT_TOKENS`), the context of `SystemLanguageModel` on macOS 27.2 where Eido runs (checked on the owner's Mac, #1070). macOS 26 has 4,096: a prompt between the two passes core's estimate, the helper answers `context_exceeded` and the request falls back, so the larger budget costs one helper call there and never a wrong answer. Code, this ADR and `apps/helper/README.md` state the same number.
- **Not changed.** No boundary rule, dependency allowlist, remote-eligible kind, egress host or invariant changes.

## Amendment: message content (ADR 0017, #1147)

Message content (iMessage, SMS and RCS text read from chat.db) joins mail, calendar, file and finance content as a class that never leaves the Mac. This amends decisions 1 and 5.

- **Invariant (1).** `AGENTS.md` now reads "mail, calendar, file, finance and message content and any fenced material never leave the Mac (ADR 0012, ADR 0017; ...)".
- **Deny (5).** Message text enters a prompt only as fenced material (`MaterialSource` `"message"`), so the core check refuses it before serialising, under any bucket. A core test sends message material under a bucket that names a vendor and asserts the remote transport is never called.
- **Context table.** `ask.answer` and `propose.intents` may now hold message text; both stay local only.
- **Not changed.** The remote-eligible list stays `["ask.plan"]`.

## Amendment: Lumo and Proton mail

Lumo, Proton's own model, becomes a fourth vendor, and the only one that may summarize mail, if the mail came from Proton Mail. This amends decisions 1, 2, 3, 5, 6 and 9. It loosens a boundary: until now no mail could leave the Mac under any signature.

- **Why this vendor (9).** The owner keeps their mail with Proton. A message that reached Proton Mail from outside, or left it for someone outside, has already been on Proton's servers in the clear, so sending a masked copy back to Proton adds no new company to those who could have read it. No other vendor has that property, so no other vendor gets the exception. Proton states that Lumo does not train on conversations and keeps no logs of them ([Lumo](https://proton.me/support/lumo)); eido cannot verify either.
- **What the API gives (6, 9).** One host, `lumo-api.proton.me`, a Chat Completions dialect that takes `max_tokens`. The client-side encryption of Proton's own Lumo apps is not in the API guides, so a request is protected by TLS on its way and Proton's servers read it. The guides describe no attestation. They do not document usage counts either: when a reply has none, the audit row holds null, not an estimate, and `inputTokens` and `outputTokens` are left out of the gate's reply.
- **Lumo for `ask.plan` (2).** Lumo takes `ask.plan` like the other three, under the same checks.
- **The one new pair (2).** `REMOTE_ELIGIBLE_KINDS` stays `["ask.plan"]`. A second constant, `PROTON_MAIL_VENDORS`, is `["lumo"]`: the vendors that may take `digest.summarize` for Proton mail. Like the first, only a code change can widen it.
- **`sources` (3).** A bucket may set `sources`, whose only value is `["proton-mail"]`. The gate accepts it only on a bucket whose one kind is `digest.summarize` and that has a vendor in its chain, and refuses a vendor on `digest.summarize` without it. The owner therefore signs the source by name. Gmail, messages, files and finance have no name in the schema, so no bucket can name them.
- **What core may send (5).** A section of a Proton Mail thread, with `origin: { source, names }`. `digest/origin.ts` sets it only when the Proton connector stored the thread, every message has someone outside Proton on it, no Proton address other than the owner's is on it, and every participant's name could be read back for masking. Mail between Proton users is end-to-end encrypted, so Lumo would be Proton's first sight of it; it stays local. So do attachments, documents, the merge of a thread's sections, and every other kind.
- **Masking (5).** The gate replaces links, addresses, phone numbers, street addresses, codes, numbers of five digits or more, card and account numbers written in groups, and the participants' names with random labels, drawn anew for each request, and puts the originals back inside the string values of the reply. The table lives in memory for that one request and is never stored, logged or sent. `isDeterministicSensitive` then runs on the masked text, so mail that uses a health, legal or money term still stays local. A number is always replaced whole: the text runs through account and card shapes before phone shapes, and a match that ends inside a longer run of digits takes the run.
- **Limits (5).** `digest.summarize`: 24 KiB of message text a call, 60 calls an hour. Over either, the section is summarized locally.
- **Headroom.** It has no Lumo route, so the gate refuses `headroomProxy` on a Lumo provider.
- **Off by default.** With no signed bucket, or no Lumo key, nothing changes.
- **Residual risk.** (a) The source rests on core's word: the gate cannot see where a string came from, so a compromised core could label other mail as Proton mail, up to the limits above, and each call is audited. (b) Masking is not anonymity: a person named only in the body, a rare event or a turn of phrase can still identify someone. (c) A contact whose own domain is hosted at Proton, or who writes with PGP, looks like someone outside Proton, so that mail could be new to Proton's servers. (d) A mail can carry instructions to the model; the reply is parsed as summary lines that cite real messages and nothing else, and no tool is offered.

## Apple

- Private Cloud Compute is not a remote vendor (#306): it needs a managed entitlement and an App Store or ad-hoc provisioned app, takes strings only, can run on Google Cloud with no way to pin, leaves through macOS system daemons the gate cannot proxy, audit or allowlist, and has no API to confirm "Improve Siri & Apple Intelligence" is off.
- Eido exposes no App Intents or Spotlight entities to Siri (#303): their results cannot be pinned on-device.
- Either reopens only if Apple documents a path the gate can pin and audit.
- Built as a local provider (owner decision 2026-12-06): Apple's on-device model (`SystemLanguageModel`, macOS 26+, about 3B parameters, 8,192-token context on macOS 27.2 and 4,096 on macOS 26; the budget in code is 8,192, which on macOS 26 costs one wasted helper call and then falls back, per #306 and #1070), called from the Swift helper (`apps/helper`). It is local, so the invariant is untouched. Its small context and string-only prompt mean it serves only buckets with no fenced material, and a bucket's provider can name it (`"apple-on-device"`). It is unavailable when the OS or hardware lacks it, and then the request runs on the llama.cpp provider.

## Not decided, not built

- Which further task kinds become remote-eligible. With (5), only `ask.plan` qualifies today, so the first build mostly proves the path (#1059).
- Sending redacted or summarised material beyond the Lumo amendment, streaming, tool use by a remote model, token probabilities, cost budgets, more than one local model.

## Consequences

- A bucket can never widen what leaves; only a code change to the list in (2) can, and that is a reviewed boundary change.
- With no assignment, or with the gate or vendor down, Eido behaves as today.
- The gate gains its first outbound call that carries prompt text. Its dependency allowlist does not change (`fetch` only).

## Amendment: the access rules (ADR 0023)

The access rules say what a **party** gets, such as the remote assistant connector. This ADR says which **model** may answer for eido itself. They are apart, and neither opens the other: no access rule adds a task kind, a vendor or a source here, and no bucket lets a party see anything.

- **What still stands.** All of the decisions: the lists in code, the signed buckets, local as the last step, the checks in core and in the gate, the audit row. `ask.plan` and the Proton mail summary are still the only two kinds that may leave.
- **The invariant (1)** no longer reads as if nothing but a remote model could take content off the Mac. `AGENTS.md` names both ways.
- **The work the rules need is local.** Judging topics, summing up an item for a reader outside the Mac and answering a remote assistant's question run on a queue that never routes to a vendor, whatever buckets are signed.
- **Masking (Lumo amendment)** goes through the one finder of private details (`findPrivate` in `@eido/schemas`), which the access rules use too. It still swaps each stretch for a random label and puts the originals back in the reply. Passwords and codes are among what it finds.
- **No password or code goes to a vendor (5).** Before the sensitivity rules, the gate looks for passwords and sign-in codes in every text of a request, with the same finder: the system text, each message, and the messages read together. It refuses a request that holds one with the reason `sensitive`, and core answers it on the Mac. That covers the owner's own question in `ask.plan`, which nothing masks, and a Proton mail summary after its masking.
- **Taking away takes a tap (4, 6).** Dropping a whole bucket, or the last steps of a chain, needs no passkey when no request then goes to a model it did not go to before. Neither does removing a vendor's key. Every other change to the list, and setting a key, is signed as before.
