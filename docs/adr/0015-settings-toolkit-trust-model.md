# 0015: The settings toolkit proposes, the owner approves

Status: accepted (#1163). The core toolkit, its gate routes and the Ask settings mode with its proposal cards are built; the rest is listed under Not built.
Related: ADR 0003, 0009, 0012

## Context

The Ask panel should answer "what does this setting do" and help the owner change settings in chat. Settings are security-relevant: connector pins, policy, file roots and inference routes already change only through a signed control ceremony (`docs/gate-signed-control-changes.md`), and ADR 0009 puts a step-up tier on every admin action. A model that could change a setting on its own say-so would void both, and a model that reads mail could be told to by an attacker.

## Decision

- **The model proposes; it never writes.** Tools are served over an MCP server in core (`packages/core/src/mcp`). A tool that can change something returns a proposal (what, from, to) and nothing else. The change happens only when the owner approves it through the flow that exists today: a step-up for reversible settings, a passkey-signed ceremony for the settings that already need one. The server has no code path that applies a change.
- **A registry holds each tool's limits.** Every tool has a kind (`read`, `reversible-write`, `signed-prepare`), an `enabled` flag and an `approval` level (`none`, `step-up`, `signed`). Shipped defaults: reads are on with `none`, reversible writes are on with `step-up`, ceremonies the gate already signs are on as prepare-only with `signed`. A disabled tool is not listed, and a direct call to it is refused.
- **Some tools do not exist.** Passkey revocation, permission-override writes, money movement and permanent deletes are never offered. `createRegistry` throws if a tool takes one of those names, so no configuration can add them (ADR 0009: the first two stay off the phone listener; the invariants rule out the last two).
- **Fenced material turns writes off.** A turn whose context holds fenced mail, message, file or calendar material is offered read tools only. The check is on the turn's prompt parts: any part that is not plain owner text counts. A request hidden in a message cannot lead to a proposal, because no write tool is listed or callable in that turn.
- **Docs are trusted.** The `docs` tool reads the repo's own markdown (`docs/*.md`, `docs/adr`, `docs/reference`) from disk on each call and cites file and heading. That text is owner-authored and ships with the checkout, so the tool stays available in a fenced turn. A miss answers "not documented".
- **Every call leaves an audit row.** The row holds the tool name, the outcome (`ok`, `proposed`, `refused`, `invalid`, `error`) and the request id. It holds no arguments, values, secrets or model text; a call to a name the registry does not have is recorded as `unknown`. The audit sink is written before the reply leaves, and if it fails the call fails closed.
- **Secrets never pass through the model.** No tool takes or returns a secret. A secret is entered in the owner's own page, as today.
- **Gate state is read through content-free routes.** The data-plane listener serves `GET /settings` (connectors with name, state, health and drift tool names; the permission tiers; devices with kind, enrolment time and whether revoked; the push subscription count; the tool limits) and `GET /settings/tools`. Neither carries an account, a credential id, a token, an error text or message content. Core's tools read only these; no state from the browser reaches them. `settings_read` returns one area of the view.
- **Limits are signed.** The owner's tool limits are a `policy.set` ceremony on target `settings-tools` (`/permissions/tools/prepare` and `/permissions/tools/complete` on the phone listener). The gate refuses a table that names a forbidden tool or a tool twice, and never loads one that is unsigned, replayed, tampered with or superseded; `GET /settings/tools` answers 503 then. Core loads the table on every message: a tool missing from it has its shipped default, a table can turn a tool off or raise its approval but never lower it below its kind's default, and when the table cannot be read every tool but the reads is off.
- **Prepare tools return the ceremony, not a preparation.** `tool_limit_prepare` and `connector_pin_prepare` return a proposal naming the ceremony (purpose, target, phone route, payload). Core never posts to a prepare route: a new preparation supersedes the cards the owner has open. `tool_limit_prepare` refuses a forbidden or unknown tool and an approval weaker than the tool's kind ships with; `connector_pin_prepare` proposes only for a connector that manifest drift turned off.
- **The gate writes the audit row.** `POST /audit/tool-call` on the data-plane listener takes the tool, outcome and request id, refuses any other field, and appends `settings.tool_call.<outcome>` with the tool as target and a hash of the three as detail.
- **Hand-rolled MCP subset.** The server speaks the JSON-RPC 2.0 messages a tool client needs (`initialize`, `ping`, `tools/list`, `tools/call`). It adds no dependency, so the gate allowlist and the boundary rules are unchanged.

## Not built

These need a gate change or a design choice the owner has not made, so they are left out and nothing stubs them:

- Tools for stack settings. They live behind the supervisor relay, not the data-plane listener.
- A first pin for a connector that has never been pinned. It needs the reviewed manifests the phone lists, which the settings view does not carry.

## Consequences

- Adding a tool is a registry entry with a kind; its defaults follow from the kind, and a test asserts the default table.
- The injection posture is one function (`isOffered`), checked on every list and call.
- The Ask settings mode (`packages/core/src/ask/settings.ts`, task kind `ask.settings`) fences every tool call's arguments and result as `source="tool"` material before the next step sees it. The turn's posture is read from its own prompt parts, so after the first result only read tools are offered. A tool-limit change is therefore proposed only from the owner's question, in the first step.
- `ask.settings` is not remote-eligible, and its prompt is always prompt parts, which the remote provider refuses, so a settings turn never leaves the Mac.
- The assistant role (ADR 0010) is offered the read tools only and gets no proposal; a missing or unverifiable role assertion counts as the assistant.
- Core returns each proposal on the Ask response; it never posts a ceremony. The web panel signs a `policy.set` tool-limit card itself: it prepares the proposed table on the gate, checks on the device that the prepared table, hash and challenge match, then asks for the passkey. A `manifest.pin` card links to the Connectors page, which runs the re-pin ceremony.
- A tool-limit proposal carries the whole table as the gate reported it during the turn. If the table changes before the owner signs, the signed table replaces it; the card shows the from and to values the owner signs.
