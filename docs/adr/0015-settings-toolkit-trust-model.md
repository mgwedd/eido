# 0015: The settings toolkit proposes, the owner approves

Status: accepted (#1163). Part of the toolkit is built; the rest is listed under Not built.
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
- **Hand-rolled MCP subset.** The server speaks the JSON-RPC 2.0 messages a tool client needs (`initialize`, `ping`, `tools/list`, `tools/call`). It adds no dependency, so the gate allowlist and the boundary rules are unchanged.

## Not built

These need a gate change or a design choice the owner has not made, so they are left out and nothing stubs them:

- Tools that read or prepare against gate state (connector pins, permission tiers, devices, push, stack settings). Core has no read route for most of that state; it lives on the phone listener, the control socket or the supervisor.
- Storing a tool's `enabled` and `approval` signed, so the model cannot loosen a limit (a `policy.set` target in the gate, modelled on inference routes).
- An audit action for tool calls: the gate's `/audit` route accepts a fixed enum of hash-only actions, and none fits.
- Routing Ask into a settings mode on the local model, and the proposal cards in the thread.

## Consequences

- Adding a tool is a registry entry with a kind; its defaults follow from the kind, and a test asserts the default table.
- The injection posture is one function (`isOffered`), checked on every list and call.
- Tool results that echo user-controlled strings must be fenced when the Ask loop feeds them back to the model; the loop is not built yet, so this is a requirement on it.
