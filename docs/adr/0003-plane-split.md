# 0003: The gate and the data plane run as two processes with two databases

Status: accepted

## Context

ADR 0001 made the gate a package. Until #42 the gate and the data-plane workers ran as modules of one Node process, so the boundary was only the import graph: a bug or a compromised dependency in core ran with the same memory, files and environment as the token store. Attachment parsing (#43) must not start before that changes.

## Decision

Two processes, two SQLite files, one narrow API between them.

- **Gate** (`packages/gate/src/main.ts`, `pnpm --filter @eido/gate start`). It owns `eido-control.db` (intents, approvals, executions, audit_log, connectors) in `EIDO_GATE_DATA_DIR` and opens no other database. It logs to `gate.log` in the same directory.
- **Data plane** (`packages/core/src/main.ts`, `pnpm --filter @eido/core start`). It owns `eido-data.db` (documents, extractions, links, obligations, entities, cursors, context_packs) in `EIDO_DATA_DIR` and logs to `data-plane.log` there.
  - Its environment is built from an allowlist: `EIDO_DATA_DIR`, `EIDO_GATE_SOCKET`, `EIDO_LLAMA_HOST`, `EIDO_LLAMA_PORT`, `EIDO_LLAMA_CHAT_TEMPLATE_KWARGS`, `EIDO_GMAIL_PROXY_URL`, `EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES`, `EIDO_DIGEST_SECTION_TOKENS`, `EIDO_REPLIES_CONFIG`, `EIDO_TRIAGE_CONFIG` (the proactive card budget, #52), `EIDO_EXTRACTION_BACKFILL_CONFIG` (how fast and how far back the extraction backfill reads), and where core's API listens (#153): `EIDO_CORE_HOST`, `EIDO_CORE_PORT`, `EIDO_CORE_BASE_PATH`, `EIDO_CORE_ALLOWED_HOSTS`. None of these carries a credential or a gate path. Started with anything else, it re-runs itself with only those (the OS's own text-encoding variable on macOS aside), so no token, Keychain or OAuth variable and no gate path can be inherited.
  - It serves core's API (#86) on loopback TCP only: started with `EIDO_CORE_HOST` set to anything but `127.0.0.1` or `::1`, it exits before opening `eido-data.db`. `tailscale serve` (#178) is the only way in, and every request but the health check needs a sign-in that still stands (ADR 0010).
  - Core exposes `GET /connectors/health` as a read-only projection from the gate for the Today page. It contains connector names, health, failure counts and bounded error/retry details; it never contains credentials, manifests or mail payloads.
  - Its configuration has no path to `eido-control.db` or to the control socket. A test fails if the core source names the control DB, `openControlDb` or the gate's control variables (the test harness, which starts the gate, is the one exception).
- **Transport.** HTTP over a local socket the gate listens on: a Unix domain socket on macOS and Linux, a named pipe on Windows. The gate listens on no TCP port.
- **Two listeners in the gate**, so the write surface is separated physically:
  - Data-plane listener, at `EIDO_GATE_SOCKET` (mode 0660). Routes only:
    - `POST /intents` proposes an intent. The gate validates, canonicalizes, hashes and tiers it itself. Core may pick the intent's id (`id`, a random UUID), so it can ask what became of a proposal whose answer was lost; an id already in use is refused. `waits: true` makes the intent wait for the owner whatever their rules say, and core sets it on everything that arrives on its own `POST /intents`.
    - `GET /intents?state=pending` lists pending intents.
    - `GET /intents/:id` returns `{ id, kind, tier, state, edited_from }`.
    - `GET /intents/:id/history` returns the state transitions.
    - `POST /audit` appends one hash-only `audit.profile.*` row for a profile change in core (#181), or `audit.ledger.*` row for a local obligation state change (#104). See "How the data plane uses the client".
    - `GET /connector-health` returns only each connector's health, consecutive failure count, bounded error code and next attempt time. Health changes are written only by the gate after observing an upstream read; core cannot set health or clear an open breaker.
    - When Proton Bridge is configured (#195): `GET /mail/proton/folders`, `GET /mail/proton/folders/:folder/state`, `GET /mail/proton/folders/:folder/messages?fromUid=&limit=`, `GET /mail/proton/folders/:folder/entries?fromUid=&limit=` and `GET /mail/proton/folders/:folder/flags?since=YYYY-MM-DD` (#1424). See "Proton mail reads".
    - When Things 3 is configured (#302): `GET /things/lists/:list`, `GET /things/items/:id`, `GET /things/projects`, `GET /things/areas`, `GET /things/tags`. See "Things reads".
    - An open connector admits one read probe after its persisted backoff. The gate reserves it atomically and closes the breaker only after that read succeeds; failed probes reopen with a longer backoff. Writes stay refused while the connector is open.
    - _Amended (back online):_ the longer backoff spares a service that is in trouble, so it does not apply to a read that never left the Mac: one that opened no connection (`unreachable`, usually no internet), or Proton Bridge, an app on the Mac, refusing the connection (`handshake_failed`). Those wait at most the manifest's `halfOpenProbeAfterMs` (60 seconds), however many came before, and core reads again then instead of at its next tick. A read whose caller hung up is not a failure of the service, and changes no health.
    - Every other method or path returns 404.
    - Request bodies are capped at 1 MiB (413 above it). Malformed JSON gets 400 with no echo of the body. A schema-invalid intent gets 422 with field paths only. A forbidden intent is stored as rejected and answered with 403.
    - No response carries a payload body, a signature or a nonce.
    - The gate writes an audit row for every proposal it accepts or refuses, including the refusals before parsing (`intent.request_refused.*`).
  - Control listener, at `EIDO_GATE_CONTROL_SOCKET` (mode 0600). It serves the same reads plus `GET /audit/chain` and `GET /audit/control` (the control checkpoint's enforced flag and deny reason, #916). Its path is never in the data plane's configuration.
- **Room for more listeners.** Each listener is a handler mounted on the same server wrapper (`createGateServer` in `packages/gate/src/internal/http.ts`), with its own socket or port. The phone listener (#85: loopback TCP behind `tailscale serve`, session-checked, with approve and reject) and the Mac-local admin listener (#78) are added as further handlers, without changing the data-plane listener or this split. The web transport is ADR 0004 (#178).
- **Client.** `createIntentClient({ socketPath })` from `@eido/gate` (`packages/gate/src/index.ts`, the only public entry) is the data plane's way into the gate for intents. It offers `propose`, `status`, `history`, `listPending` and the read-only `getConnectorHealth`. Its sibling `createAuditClient({ socketPath })` offers `record`, for `POST /audit`. The third, `createProtonMailClient({ socketPath })` (#195), offers `listFolders`, `folderState`, `fetchRaw` and `listFlags` over the mail read routes. These clients are the data plane's only ways into the gate.
  - Every response is parsed with its schema from `@eido/schemas`.
  - If the gate cannot be reached, a call rejects within 2 s with `GateUnavailableError`. Nothing is queued and nothing silently succeeds.
  - A refusal rejects with `GateRequestError`: status, code, and the field errors for a 422.
- **Direction.** The gate calls nothing in the data plane: dependency-cruiser's `gate-imports-schemas-only` rule forbids any workspace import from `packages/gate` except `@eido/schemas`, and the boundary fixture proves the rule fires. `gate-internals-are-private` still keeps everyone else on the public entry point.
- **The stdlib `http` exception.** ADR 0001 says the gate uses `fetch` and no other network library. `fetch` cannot target a socket path without a new dependency, so both sides use Node's `node:http` with `socketPath`. This is the one exception; it adds no dependency, and `packages/gate/ALLOWED_DEPENDENCIES` is unchanged.
- **Test harness.** `spawnPlanes({ tmpDir })` (`packages/core/src/planes/spawn-planes.ts`) starts both processes against temp databases and sockets and tears them down; #43 and #56 reuse it.

## How the data plane uses the client (#141, #153)

- Propose inside the core transaction that records the work. A call resolves to `{ id, tier, state, reason? }`.
- Commit only when the call resolves and `state` is not `rejected`. Roll back when:
  - it rejects with `GateUnavailableError` (the gate is down), or
  - it rejects with `GateRequestError` (the gate refused the request), or
  - it resolves with `state: "rejected"` (policy refused the intent; `reason` says why).
- Core's profile audit sink (#141, #153) calls `createAuditClient(...).record` inside the same transaction, not `propose`. There is no audit intent kind and no exemption to the auto-tier policy (#181).
  - `POST /audit` takes a `GateAuditRecordRequest` from `@eido/schemas`: the action (`entity.create`, `entity.update`, `entity.delete`, `account.assign`, `account.unassign`, or the obligation state changes `obligation.done`, `obligation.resolve` and `obligation.reopen` from #104) and the subject, before and after hashes. Nothing else is accepted, so no record goes to the gate in clear.
  - The gate validates the body with the schema, then checks that every hash is lowercase hex and that the before and after hashes are null or set as the action requires. A refusal is 400 (413 over 1 MiB) and is audited as `audit.request_refused.*`.
  - The gate appends the row itself: actor `data-plane`, action `audit.profile.<action>` (`audit.ledger.<action>` for `obligation.*`), target the versioned subject tag for new profile rows (the subject hash for ledger rows), and a detail hash over the action and stored tags or ledger digests. It answers 201 with the row's `seq`. The data plane still never writes `audit_log`.
  - Commit when the call resolves; roll back when it rejects with `GateUnavailableError` or `GateRequestError` (including the client's 2 s timeout).
  - The audit call runs before `COMMIT`, so the gate's row can outlive the change it records: a timeout that fires after the gate appended the row, or a `COMMIT` that fails after the call resolved, rolls the change back but leaves its audit row. The log can hold an entry for a change that never committed; it never misses one for a change that did.
  - `node:sqlite` has one connection and the call is awaited inside the transaction, so the profile store runs its calls one at a time: no read sees, and no other write joins, a transaction whose audit call is in flight. The 2 s timeout bounds how long one call holds the queue. The store admits at most 32 calls, including the active one; excess calls fail immediately with `busy` (HTTP 503), and the caller may retry after capacity frees.
  - Legacy profile audit rows retain unkeyed SHA-256 of JSON-serialized values. Core must compute them before calling the gate because `POST /audit` accepts hashes only, while the gate alone may hold credentials and cryptographic secrets. A key in core would break that boundary; sending clear profile values to the gate would broaden its data access. A reader of the gate audit log can test guesses for low-entropy subjects such as an email address and recover them by dictionary attack. The hashes hide clear values from casual inspection, not from such an attacker. They support correlation and digest comparison; audit-chain integrity is a separate property. Neither provides confidentiality for guessable values. The decision for new rows is below (#193).

## Profile audit subject privacy decision (#193)

The threat addressed is an attacker who obtains a read-only copy of `eido-control.db` or its `audit_log`, but cannot read the gate's secret vault, observe the gate socket, or send requests to it. This includes an exposed backup containing only the control database. A compromised gate can read the key and test guesses; a compromised data plane already sees clear profile data. A local attacker who can read both the log and the data-plane socket can also test guesses through the audit endpoint, so this change does not substitute for the OS isolation in #70. Repeated subjects within one installation remain linkable, and action names and row timing remain visible.

For **new** `audit.profile.*` rows, select gate-side HMAC-SHA-256 pseudonyms (#204). Core continues to send its existing SHA-256 digests, not clear values or a key. The gate uses a random 256-bit per-installation key kept in its vault outside `eido-control.db`; it derives separate, domain-separated tags for the subject, before and after digests and stores only those tags. The audit detail hash is computed from the action and tagged values, never from the incoming unkeyed digests. The API still returns only the sequence number. The gate must fail the audit request if the key is unavailable, so core rolls its transaction back rather than silently storing an unprotected row. This uses the keyed construction in [RFC 2104](https://www.rfc-editor.org/rfc/rfc2104.html). The gate receives an unkeyed digest and can test candidate clear values itself; the decision protects the audit-log-only reader, not the gate or a socket observer.

The log is append-only, so historical unkeyed rows cannot be rewritten or made confidential retroactively. New rows need an explicit scheme and key-epoch marker so readers do not mistake legacy hashes for pseudonyms; a lost key must not be silently regenerated under the same marker. Rotation starts a new epoch and leaves old rows intact. The implementation and tests for storage, versioning, failure and rotation are #204; legacy rows retain their dictionary-attack exposure after deployment. New rows use `hmac:v1:<epoch>:<key fingerprint>:<tag>` targets; see `infra/keychain-vault.md` for initialization, key loss and rotation.

An [RFC 9497](https://www.rfc-editor.org/rfc/rfc9497.html) OPRF or VOPRF could blind core's input from the gate socket, but that is outside this log-only threat. It would require a new evaluation endpoint and cryptographic implementation, and a caller with access to that endpoint could test guesses online. The RFC itself discusses risks from evaluation-oracle access and rate limiting (Section 7.2.3). Gate-side HMAC keeps the existing one-call audit path and avoids creating a separate evaluation oracle; it still needs socket access control because an attacker able to submit chosen audit entries and read the resulting log can test guesses.

## Proton mail reads (#195)

- The gate reads Proton Bridge over IMAP for core and returns raw RFC 5322 messages, base64-encoded; core parses them. The gate never parses bodies.
- `fromUid` is required (1 to 2^32-1). `limit` defaults to 50 and is capped at 100. A page holds at most 32 MiB; a message over 25 MiB is not returned and its UID is listed in `skipped`. Folder listings return at most 1000 folders.
- `flags` returns the Message-ID and read state of the messages received since `since`, newest first, at most 2000, with `truncated` when there are more. The gate opens the folder with EXAMINE and fetches flags and the Message-ID header with BODY.PEEK, so it changes no flag and returns no subject, address or body. A message with no Message-ID is named `proton:<folder>:<uidValidity>:<uid>`.
- `entries` returns, for every message from `fromUid` on, its UID, Proton's id, Message-ID, sender address, arrival time, and read and star marks, at most 500 a page; `next` is the UID to go on from. No subject and no body. The folder is opened with EXAMINE. A message Bridge cannot open comes without an id.
- An unknown folder is 404. A bad query or folder encoding is 400. Bridge unreachable is 502 `handshake_failed`; a refused password is 502 `auth_failed`, and the gate does not log in again with that password until the vault holds a new one. Any other Bridge failure is 500 with no Bridge text.
- Each call writes one audit row (actor `data-plane`, target `proton-mail`) whose detail hash covers counts only: folders, messages, skipped and bytes. Folder names, subjects and bodies are never in the audit log.
- The client allows 60 s for every mail read, above the gate's own waits on Bridge.
- Writes do not use these routes. Approved mail intents run through the executor's Bridge writers (`packages/gate/src/internal/bridge/writers.ts`), which accept only the pinned `proton-mail` connector with password auth and no HTTP egress.

## Things reads (#302)

- The gate reads Things 3 over macOS AppleScript using `osascript` on fixed script templates with parameters passed strictly through `argv`; core receives structured JSON items and projects. The gate never interpolates user input into script sources.
- When Things does not answer, the gate returns 502 with code `things_unavailable`, and the message and the connector's `lastError` say which it was: `timeout` (the script ran into its limit), `not_open` (macOS had no running Things to ask) or `unavailable` (anything else). When macOS Automation permission is denied, the gate returns 502 with code `automation_denied` and disables the connector (no retry).
- `GET /things/items/:id` answers `404 not_found` for a to-do that does not exist, and also when the read script fails inside Things, which it reports the same way. A to-do in the Trash keeps its id and still reads open. So core closes its copy of a to-do only when the to-do is in the Trash, or when two lookups an hour apart do not find it. The scripts are pinned by hash in the Eido Helper, so changing one means rebuilding the Helper on the Mac.
- _Amended (quiet reads):_ core reads the five to-do lists every 10 minutes (`EIDO_THINGS_SYNC_MINUTES`), not every minute, and before the morning brief, a question or a request when the last read is over 2 minutes old. The manifest's `intervalSeconds: 60` is how often core looks whether a read is due, so the pinned manifest does not change.
- _Amended (one list at a time):_ Things answers one Apple event at a time, so the gate runs one list read at a time (`packages/gate/src/internal/things/list-turns.ts`); the same list asked for meanwhile is read once and answers both, unless a change ran in between. A list read may run 45 s where the gate runs `osascript` itself, and 50 s with its wait for a turn, under the 60 s its callers wait; the session bridge keeps its 10 s. A read whose turn does not come is refused and does not count as a failure of Things. Reads of one item and writes do not queue and keep 10 s.
- Each call writes one audit row (actor `data-plane`, target `things`) whose detail hash covers counts only: items, projects, areas, tags. To-do titles, notes, and project names are never in the audit log or gate logs.
- Writes do not use data-plane routes. Approved Things intents run through the executor's Things writers (`packages/gate/src/internal/things/things-writers.ts`), which accept only the pinned `things` connector with `macos-automation` auth and no HTTP egress.
- Launchd automation grant attribution: when the gate runs as a launchd service (`launchd.plist`), macOS attributes the AppleEvents automation permission to the launching executable (`node` or a dedicated wrapper). To scope the grant strictly to Eido rather than all node scripts, production packaging runs the gate via a dedicated signed wrapper binary.

## Proton Bridge TLS pin (#218)

The gate authenticates Bridge on loopback before sending its vault-held Bridge password. Production configuration accepts only STARTTLS or implicit TLS. `EIDO_BRIDGE_TLS=none` is refused, and there is no self-signed bypass (the gate refuses to start if the retired `EIDO_BRIDGE_ALLOW_SELF_SIGNED` is set); direct clear-text settings remain in the fake-Bridge test harness only. IMAP and SMTP trust the exported Bridge certificate as a local CA and require an exact SHA-256 fingerprint match on the peer certificate. A different certificate fails the handshake before LOGIN or AUTH. The same pin applies to both ports; rotation needs an explicit new export, fingerprint and gate restart.

On first setup (#68), use Bridge's **Export TLS certificates** setting to obtain its certificate. Keep only the public certificate in a gate-owned file; never place Bridge's exported private key in Eido's data directory. Compute the SHA-256 digest of the certificate's DER bytes out of band (`openssl x509 -in bridge-cert.pem -outform DER | shasum -a 256` on the Mac), then set `EIDO_BRIDGE_CERT_PATH` to the public PEM file and `EIDO_BRIDGE_CERT_SHA256` to its 64-character lowercase hex digest in the gate's launch configuration. Do not learn the pin by connecting to an unverified loopback port: another local process could be listening there while Bridge is down. The gate checks the file against the configured digest at startup and uses that exact certificate for each TLS connection. Proton documents the export setting at https://proton.me/support/comprehensive-guide-to-bridge-settings.

The tests cover the pin against a fake Bridge with a generated certificate, over implicit TLS and over STARTTLS on both IMAP and SMTP: the pinned certificate connects, and a different certificate or a different fingerprint fails with `handshake_failed` before any LOGIN or AUTH reaches the server.

### Manual check against a real Bridge (#197)

The fake Bridge cannot prove that Bridge itself behaves the same way. Run this once with a live Bridge account, and again after a Bridge upgrade, then write the results (Bridge version, date, each step's outcome) in #197 or the follow-up issue:

1. Set up Bridge and the pin as in `infra/README.md` ("First run", "Certificate pin"), with `EIDO_BRIDGE_TLS` unset (STARTTLS, Bridge's default) and `pnpm --filter @eido/infra bridge health` passing.
2. STARTTLS: start the gate and run core's Proton sync. INBOX must sync without a gate error. Then point `EIDO_BRIDGE_CERT_PATH` and `EIDO_BRIDGE_CERT_SHA256` at a different certificate and its digest (for example one made with `openssl req -x509` for `example.invalid`): the sync must fail with `handshake_failed`. Restore the real pin.
3. APPEND: approve an `email.draft` addressed to the assistant's own address. It must appear in Drafts in Proton's web client with the draft flag.
4. UID MOVE: approve an `email.trash` for that draft, or send it with `email.send` and its `draftId`. The draft must leave Drafts and appear in Trash, not be deleted. The gate refuses the move with `unsupported` when Bridge does not advertise `MOVE`, rather than emulate it with a delete; record that outcome if it happens.
5. Sender checks: open the source of a mail from outside and of one from another Proton account. The first must start its results with `Authentication-Results: mail.protonmail.ch` (or another `protonmail.ch` host) and its first `Received` line must say `by` such a host. The second must have `X-Pm-Origin: internal`, no results, and the one line `Received: from mail.protonmail.ch by mail.protonmail.ch`. With other headers the access rules open no Proton mail by its sender (ADR 0023).
6. Record anything Bridge does differently from the fake (capability names, folder names for Drafts and Trash, error text) in the issue, with a test for it in `packages/gate/src/internal/bridge/`.

## What is not decided here

- OS-level isolation: two macOS users, file ownership, sandbox profiles, pf rules (#70), and the live-host isolation test (#56). Until then the two processes may run as the same user, and the split is enforced by configuration, the environment allowlist and the tests.
- Whether the llama-server loopback port is a third allowed destination for the data-plane user (open question on #42).

## Consequences

- A crash or compromise in the data plane no longer shares memory, environment or database handles with the gate.
- Every gate call from core is an HTTP request over a local socket and can fail; callers must handle `GateUnavailableError`.
- The gate is a long-running service that must start first; the data plane fails its calls, and does not queue them, while the gate is down.
- Both packages run their TypeScript directly with Node's type stripping and a small resolve hook (`src/ts-hooks.ts`), so gate and core sources avoid syntax that needs transpiling (such as parameter properties).
