# 0012: Inference is local by default; an AI outside eido answers only where the access rules let it read

Status: accepted (#1053), and changed at its core on 2026-12-24 (#1482). **What holds today is the last amendment, "The access rules decide who may answer".** Decisions 2 to 5, the escalation chains and the Lumo route for mail summaries ended with it. They stay on this page as the record of what was decided and why.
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

_Still built, with one change in the last amendment: it is a setting of the Mac and no longer one of a bucket._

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

_Ended by the last amendment. `when` on a line of the access rules took its place._

A bucket may set `escalateTo`, an array of 0 to 2 providers, each shaped like `provider` (`"local"`, `"apple-on-device"` or `{ vendor, model, headroomProxy? }`). The bucket's `provider` is the first step and `escalateTo` the steps after it. This amends decisions 3 and 8; decision 8's fallback to local becomes the last step of the chain.

- **Triggers.** The router moves to the next step when a step: errors, times out, refuses, returns an empty reply, returns a reply that is not valid JSON, or returns a reply that fails the request's own schema. Each trigger is a failure of that step only; the next step gets the same request.
- **Local is always last.** After the final listed step, the local llama.cpp provider answers. It is implicit and cannot be removed, so a chain never ends in a refusal the owner did not choose. A chain that already ends on `"local"` does not call it twice.
- **Caller abort.** An abort by the caller is rethrown and never escalates: it is not a failure of the step.
- **Vendor steps are eligible-only.** The gate applies decision 2 to every provider of a bucket, `provider` and each `escalateTo` step alike: a vendor step on a kind outside `REMOTE_ELIGIBLE_KINDS` makes the whole list unpreparable and unstorable. The list stays `["ask.plan"]`; an escalation chain cannot send any other kind to a vendor. Decision 5's checks (fence, size, rate, `isDeterministicSensitive`) run on every vendor step, and each vendor call is audited as in decision 7.
- **Addressing a step (#1136).** `POST /inference/remote` takes an optional `step`, 0 to 2: 0 (or omitted) is the bucket's `provider`, n is `escalateTo[n - 1]`. The gate resolves the vendor itself from the first bucket that matches the kind and token filter, so core never names a vendor or model. Every step passes the same checks as step 0 (eligible kind, signed assignment, vendor key, size, rate, `isDeterministicSensitive`), and each is audited with the vendor it reached. A step the bucket lacks, or one that is `"local"` or `"apple-on-device"`, is refused as `no_assignment` and nothing is sent.
- **Limits.** At most 16 buckets and 2 escalation steps, in the schema and in `MAX_BUCKETS` and `MAX_ESCALATION_STEPS` in the gate.
- **Capabilities read.** `GET /inference/capabilities` on the phone listener (session) returns `{ remoteEligibleKinds, vendors, keys: [{ vendor, set }], maxBuckets, maxEscalationSteps }` so the settings page offers only what the gate would accept. `keys` says whether a vendor has a key in the vault and never carries one; an unreadable vault (locked keychain) answers 503, not "no key".
- **Apple context.** One budget, 8,192 tokens (`APPLE_CONTEXT_TOKENS`), the context of `SystemLanguageModel` on macOS 27.2 where Eido runs (checked on the owner's Mac, #1070). macOS 26 has 4,096: a prompt between the two passes core's estimate, the helper answers `context_exceeded` and the request falls back, so the larger budget costs one helper call there and never a wrong answer. Code, this ADR and `apps/helper/README.md` state the same number.
- **Not changed.** No boundary rule, dependency allowlist, remote-eligible kind, egress host or invariant changes.

## Amendment: message content (ADR 0017, #1147)

_Ended by the last amendment. Texts are an area of the access rules, closed until the owner opens it._

Message content (iMessage, SMS and RCS text read from chat.db) joins mail, calendar, file and finance content as a class that never leaves the Mac. This amends decisions 1 and 5.

- **Invariant (1).** `AGENTS.md` now reads "mail, calendar, file, finance and message content and any fenced material never leave the Mac (ADR 0012, ADR 0017; ...)".
- **Deny (5).** Message text enters a prompt only as fenced material (`MaterialSource` `"message"`), so the core check refuses it before serialising, under any bucket. A core test sends message material under a bucket that names a vendor and asserts the remote transport is never called.
- **Context table.** `ask.answer` and `propose.intents` may now hold message text; both stay local only.
- **Not changed.** The remote-eligible list stays `["ask.plan"]`.

## Amendment: Lumo and Proton mail

_The route for mail summaries ended with the last amendment, and so did the masking that came with it. Lumo stays, as one of the AIs the owner's rules can name. What this section says of Proton's service still holds._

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

## Amendment: a second, smaller local model

A second llama.cpp server can run a smaller model beside the main one, for work that needs a quick answer more than a careful one. "Local" in the decisions above is then the two together. This adds nothing that a bucket can name.

- **Local, so the invariant is untouched (1).** Core reaches it on the same loopback host as the main model, at its own port (`EIDO_LLAMA_SMALL_PORT`), behind the same `loopbackBaseUrl` guard and with the same client. Fenced material reaches it as token ids, never as plain text. Which of the two reads a text is no question of access, so it is a setting of the Mac and needs no signature.
- **Its jobs are a list in code** (`SMALL_MODEL_KINDS`): picking what a typed question asks for, summing up a thread, and naming a document's type. The check on a proposed write stays with the main model, because it is a guard. So does all that a reader outside the Mac may get under the access rules, and a remote assistant's question.
- **The main model stands behind it (8).** When the small one is down, slow or not set up, has too small a context, or gives an answer that is empty, not JSON, off the schema or from a prompt that seems cut, the main model takes the job. A local model that is down is never a reason to send work off the Mac.
- **A saved summary is filed under the main model.** Its id is part of the key whichever of the two wrote the summary, so turning the small one on or off keeps saved summaries and touches only new ones. Changing the main model makes them all again, as before.
- **Not set up is the default.** Core connects on the first job that needs it and again after any failure, so it can start later, stop and come back without a restart of core, and the main model never waits for it at start.
- **One job at a time.** The inference queue still runs one job at a time across both servers, because they share one GPU and its memory. A second model can make a job shorter; it does not run two at once.

## Apple

- Private Cloud Compute is not a remote vendor (#306): it needs a managed entitlement and an App Store or ad-hoc provisioned app, takes strings only, can run on Google Cloud with no way to pin, leaves through macOS system daemons the gate cannot proxy, audit or allowlist, and has no API to confirm "Improve Siri & Apple Intelligence" is off.
- Eido exposes no App Intents or Spotlight entities to Siri (#303): their results cannot be pinned on-device.
- Either reopens only if Apple documents a path the gate can pin and audit.
- Built (owner decision 2026-12-06): Apple's on-device model (`SystemLanguageModel`, macOS 26 and later, about 3 billion parameters), called from the Swift helper (`apps/helper`). Its context is 8,192 tokens on macOS 27.2 and 4,096 on macOS 26. It takes strings only. How it is used is in the last amendment.

## Amendment: the access rules decide who may answer (ADR 0023, #1482)

Until now this page kept a second set of access rules beside the owner's own. A bucket said which kind of work went to which vendor, code said which kinds could ever go, and in practice almost nothing could. An owner who wanted an outside AI to read their mail had no way to say so, and one who opened mail to Claude had to learn a second screen to see that a bucket was something else.

An AI outside eido is now a **party** of the access rules, like the remote assistant. There is one place that says who reads what. This replaces decisions 2 to 5 and 8, and changes 1, 6 and 7.

**Who.** Five parties are models that eido can ask: Apple's on-device model, Lumo, Anthropic, OpenAI and Gemini (`MODEL_PARTIES`, in the order they are asked). They read and never act. Apple's model stands just outside the fence, because Apple says it runs on the Mac and makes no promise that nothing is ever sent. The dial opens it at the widest setting alone. It opens none of the other four at any setting: only a line the owner drew and signed does.

**When.** A line for one of them says when it is asked: only when the Mac's own answer is not good enough (`fails`, the default), before the Mac (`first`), or in the Mac's place (`only`).

- **The Mac's answer is good enough** when it cites what it read and does not say that nothing was found. That is a check in code, not a guess by a model.
- **Before the Mac or in its place** counts only when the rules let that AI have some of every item the Mac would read, none of those lines says `fails`, and it can be handed as much of each as the Mac's own prompt would hold and its rule lets through. It answers in the Mac's place only where all of them say `only`. In every other case the Mac answers first, so an answer is never quietly written from half of what was found.
- **In a conversation** no earlier turn is sent. Once there are some, an AI that goes first is asked after the Mac, since it knows nothing of them. One in the Mac's place is still asked, with the question as it was typed. So `only` sends more than `first`, and going from one to the other opens access and takes the passkey.
- **When it cannot be asked**, the Mac answers, except under `only`, where eido says that the owner's rules let nobody else answer, and why: it could not be asked, not everything could be got ready, it did not answer, it refused the key, or its answer was of no use. More than one AI may be asked, one after the other, until one gives a good answer. All of them together have 90 seconds. The Mac's model is free for other work meanwhile, and stopping the question ends the call.
- **A Mac model that is down sends nothing out.** The question fails, as before. An outage is no reason to open anything.

**For what.** One thing: a question the owner typed in eido. Everything eido does by itself stays on the Mac, and so do the judging of topics, summaries for a reader outside, reply drafts, proposals, the test bench, a question about settings, a question from a remote assistant and a spoken question. A spoken answer has no place to say who read the item (ADR 0016), and Talk on the iPhone counts as spoken.

**How.** Core finds the items and works out what the rules give each AI of them. A long text goes as its parts that hold a word of the question, and only as much of them as there is room for. What says that a number is an account's can be in a part left out, so core looks for details in the whole text first, and takes out each one that would not be found again in what is left. A number that one part calls an account's is taken out wherever the item repeats it, and an event with a place too long to look for gives no title where places are hidden. It sends the gate the question, the owner's own date and those items, each with the facts it knows and its times on the owner's clock. It has no other way out. Then the gate (`inference/outside.ts`):

1. decides again on every item, from the rules in force. One item that is not open refuses the whole question, because then core was wrong about the rules. An attachment gets no more than its mail, and someone who is only copied in can close an item and never open it. A text goes only while the choice of Messages conversations that core last read them under is the one in force, as for a remote assistant (ADR 0018);
2. takes out what the rules hide, passwords and codes always. A hidden name or number becomes a stand-in made anew for each question, which means nothing outside it, and core puts the original back in the answer on the Mac. One that an answer puts inside a web or mail address stays as it is, so opening the link tells nobody what it stood for. A part that names a sensitive subject reads `[hidden]`, and so does an event's place where dates and places are hidden. If a detail of six characters or more that was hidden in an item is still in what would be sent of it, nothing is sent; a shorter one can stand in another word by chance;
3. writes the prompt itself. The items are fenced as material and no tool is offered. The question goes through the same hiding, and one that speaks of a password, a PIN, a code, a sign-in or a key at all is refused and stays on the Mac: the finder cannot tell a password from other words where nothing says which word it is ("is velvetorchard still our wifi password?");
4. checks the size (64 KB, or 16 KB for Apple's model) and the rate (60 questions an hour for each AI, and 300 for all of them, refused ones included);
5. reads the key, looks at the rules once more, and makes the call: 60 seconds for one try and 90 for the whole. What the owner closed while the key was read is closed for this question too, and the rules are looked at again before anything is sent a second time. For Apple's model, which the gate does not talk to, it hands core the finished prompt, and core passes it to the helper;
6. writes it down. `inference.remote` is in the audit log before anything leaves, and when it cannot be written nothing is sent. `inference.remote.ended` says how the call ended, and `inference.remote.refused` stands alone for a question that was not sent. A row holds which AI, which rules opened the items (an item's own rule by its area alone), how many items, in how many places something was taken out, the model, token counts, the outcome, and hashes of the request and the reply. No word of the question, an item or the answer, and no item's id.

The answer comes back as a claim, like the Mac's own. It has to cite items it was given, about to-dos and events too, and the screen names the AI that read them, also when the conversation is opened again later. It names any other AI that was sent items and gave no answer that counts. An answer that stopped at its longest says that its end may be missing.

**Which model.** The owner picks one of the models that the provider lists for their key; none can be typed, and one that searches the web is not offered, since a search would carry the question further. The choice opens nothing, since the rules name the provider, so it takes no passkey. Nothing is preselected, and no model is named in the code.

**Headroom** is used when `EIDO_HEADROOM_URL` or `EIDO_HEADROOM_SOCKET` is set, for every provider but Lumo, and never otherwise. What it is handed has already been through the steps above. The gate goes direct only when Headroom could not be reached at all or gave back a text it cannot restore: once Headroom may have passed a request on, sending it again could be billed twice.

**What was signed before.** No old route carries over. A route named a kind of work, and a rule names what may be read and by whom, so none means exactly the same. The gate still reads the old list to tell the owner which routes ended, until they press "Got it" (`POST /inference/ended/dismiss`), and nothing is sent for one. Masked Proton mail for Lumo ended with the rest. An owner who wants Lumo to read mail draws a line for it.

**The invariant (1)** in `AGENTS.md` now names one way out, the access rules, for an assistant and for a model alike.

**Known gaps.**

- What an AI has read cannot be taken back. Its provider keeps what it keeps, under the terms in decision 9.
- Hiding is a best effort (ADR 0023, section 10). A person can be known from a turn of phrase, and a summary can say in other words what the rules hide.
- The gate decides on facts that core reports, such as who an item is from. A core that was taken over could misstate them, up to the size and rate above, and each call is in the log.
- The gate cannot see what Apple's model or the helper does with a prompt it cleared. The row says `cleared`, not `ok`.
- When a to-do is due or an event takes place is sent only at "every word" or in a summary. An AI that gets less of one may say that it cannot tell.
- A question that the Mac answers badly and still with a source counts as answered. The owner can say `first` where they trust another AI more.
