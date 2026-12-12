# 0018: Claude reaches the gate through a relay the gate dials out to

Status: proposed (#1186). Related: ADR 0003 (plane split), 0004 (tailnet web app on :8443), 0015 (core's MCP toolkit), #1187.

## Context

The owner uses Claude as an assistant and wants it to see what eido sees and to suggest changes, the way it already reaches Things through the things-mcp-server relay. A Claude custom connector is a public HTTPS MCP endpoint with OAuth. eido has no public endpoint and should not get one: core has Funnel off, the web app is tailnet-only on :8443 (ADR 0004), and every external write needs a passkey-signed approval.

The Things relay already solves "public MCP endpoint, nothing listening on the Mac": a small container on the Mac's loopback holds OAuth (dynamic client registration, a passphrase sign-in page with a lockout, an allowlist of Anthropic's outbound ranges) and forwards each JSON-RPC message to whoever long-polls its agent port with the right bearer token. Tailscale Funnel publishes the container's public port. Nothing in the relay knows what Things is, apart from display text.

Tailscale Funnel only publishes ports 443, 8443 and 10000. The Things relay holds 443 and eido's web app holds 8443 (tailnet only, but the port is taken on that node).

## Decision

1. **A second copy of the Things relay, not new relay code.** `infra/assistant-relay/` runs the things-mcp-server relay image as its own Compose project (`eido-relay`) in its own Colima VM, with its own passphrase, agent token, state and OAuth clients. things-mcp-server gained two display settings for this (`THINGS_RELAY_SERVICE_NAME`, `THINGS_RELAY_CONSENT_PURPOSE`, its PR #19); nothing else differs. Rejected: vendoring the relay into eido (a second copy of security-critical OAuth code to keep in step, and express plus the MCP SDK in the tree); a shared package (the same dependencies, for code eido never runs itself); one relay with two backends (one passphrase and one OAuth client set would then open both Things and eido, and eido's would need Things' availability). _Amended:_ the relay moved out of things-mcp-server into its own repo, mac-mcp-relay, which installs each relay as a named instance; `infra/assistant-relay/` now runs its installer for instance `eido` with the same ports, scope and volumes. Still a separate relay, not new relay code in eido.
2. **Public on Funnel port 10000.** The connector URL is `https://<mac>.<tailnet>.ts.net:10000/mcp`. Path routing on 443 was rejected: the OAuth discovery documents live at the origin's root.
3. **The gate dials out; it listens on nothing new.** The gate long-polls the relay's agent port at `http://127.0.0.1:23927` with `fetch` (`EIDO_ASSISTANT_RELAY_URL`, loopback only), answers each message in process and posts the answers back. The host egress plan adds one pf rule letting the gate user reach that loopback port, as it does for Headroom. The gate gains no dependency and no listener.
4. **The agent token lives in the gate's vault.** `pnpm stack:gate assistant-link` asks the running gate, over its control socket, to make a new random token; the gate stores it in its vault (`assistant-relay` / `api_key`) and answers with its SHA-256 only, which the installer writes into the relay. The token is never printed. Running it again replaces the token.
5. **A narrow MCP subset in the gate.** As in ADR 0015, the gate answers `initialize`, `ping`, `tools/list` and `tools/call` itself (protocol 2025-06-18 and 2025-03-26). Reads go through the gate's own data-plane routes as in-process requests, so the existing checks and audit apply, and the results are then narrowed: ids, titles, dates and states, no notes, no attendees, no calendar event titles. A value that the deterministic sensitivity check flags (`policy.sensitivity`) is withheld. Every call writes one audit row (actor `gate`, action `assistant.tool_call.<outcome>`) holding only hashes of the arguments and the reply. Calls are limited to 60 a minute.
6. **Proposals only, always behind a passkey.** The proposal tools create approval-queue intents with `propose()`, origin `reactive` and a fixed rationale that says Claude proposed it. A new `remote` flag makes the policy decision `approval` even where the policy would allow the action automatically, so nothing Claude asks for runs before the owner signs it with a passkey. No tool executes anything, moves money or deletes.
7. **The owner chooses the surfaces on the Mac.** `EIDO_ASSISTANT_SURFACES` lists what Claude may see: `status` (default: approvals waiting, connector health, counts and states only), `things`, `calendar_busy` (busy intervals, no titles), `reminders` and `proposals`. This is owner-local configuration like the other gate settings in stack.env, not a signed policy target. A signed target would need a new web signing flow; the risk it would cover is someone with the owner's shell widening the surfaces, and that person can already read the gate's data directory. Revisit with #1187.

Not offered: replies-owed counts and local-model answers over mail and files. Both live in core, and the gate does not read core.

## Consequences

- The boundary changes: one new outbound loopback pf rule for the gate user; one new control-socket route (`POST /assistant/link-token`); a remote proposal can no longer be auto-approved. Core and the web app are unchanged.
- The relay sees every tool call and reply in clear text, as the Things relay does. It runs on the owner's Mac, in a read-only, non-root container with no host folders.
- Claude's own servers see what the enabled tools return. The default surface returns counts and states only.
- Not built: a signed surfaces setting, a web view of assistant calls (they are in the audit log), and anything reading core.
