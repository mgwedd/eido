# 0019: The owner signs what a remote assistant sees, by sensitivity, and how its proposals are approved

Status: proposed. Related: ADR 0018 (remote assistant connector), ADR 0015 (signed settings toolkit limits), #1187.

## Context

ADR 0018 let Claude reach the gate through the Mac's relay gateway, with `EIDO_ASSISTANT_SURFACES` in `stack.env` choosing what it may see and every proposal waiting for a passkey. In use, the owner works with one assistant stack: Claude (as their executive assistant), Things, the relay and eido. They move between these surfaces and want the same answers and the same approvals wherever they are. Two things got in the way:

- **The controls were coarse and lived in a file.** Surfaces could only be widened or narrowed by editing `stack.env` and restarting, and only by whole surface. The owner wants to wall off one capability (say, calendar titles) without losing the rest, from the phone, with the same passkey that guards every other control change.
- **Every proposal asked for a passkey.** A reversible, low-stakes change the owner's own permission tiers already let eido make automatically (a new Things to-do) still waited in the queue when Claude asked for it. That is approval exhaustion: the owner learns to approve without reading, which weakens the passkey for the changes that matter.

The owner's direction: reading and sending mail and messages, and anything about money, are off by default; ordinary planning data is on; and approvals are kept for what is sensitive or consequential.

## Decision

1. **Each tool has a sensitivity, and that sets its default.** `low` is the owner's ordinary planning data (Things, calendar, reminders, approvals and connector status, and proposals); it is on unless the owner turns it off. `sensitive` is mail, messages, money and anything else whose content the owner would not want read by default; it is off until the owner turns it on. Every tool shipped now is `low`. No mail, messages or finance tool exists yet (decision 7).
2. **The owner signs one access table.** `approved_assistant_access` holds `{tools: [{name, enabled, approval?}]}`, the whole replacement each time, under the same `policy.set` ceremony as ADR 0015 on target `assistant-access`. The phone listener serves `GET /assistant/access` (every tool, its group, sensitivity, default and current access; no content), `POST /assistant/access/prepare` (session) and `POST /assistant/access/complete` (signed). The web app's Settings has a Claude access page that checks the prepared table on the device before the passkey. A tool the table does not name keeps its default. The table is re-verified against its approval, its audit row and the chain on every read; a table that does not verify falls back to the status tools only, with every proposal asking for the passkey. The audit row is `assistant.access.changed`, hashes only.
3. **`EIDO_ASSISTANT_SURFACES` becomes a Mac-local ceiling.** Unset, it allows every surface and the signed table decides. Set, it is the most the table can turn on, so someone holding the owner's phone session cannot widen past what the Mac allows. A tool outside the ceiling is off whatever the table says. A new surface, `calendar`, carries event titles, times and places (never notes or guests), separate from `calendar_busy`.
4. **Each proposal tool has an approval mode.** `each` (the default): the proposal waits for the passkey, as ADR 0018 decided. `policy`: the proposal keeps the tier the owner's own signed permission tiers give its kind, so a kind they set to auto runs at once, and the answer says it ran. The permission floors are unchanged and apply first: Apple writes, deletes, sending messages and anything not reversible always wait for the passkey. `policy` is a signed choice per tool; nothing reaches it by default. Each remote proposal that kept its tier writes `intent.remote_policy_tier` (tier and payload hash), so the audit shows which runs skipped the queue and why.
5. **The tool list follows the table live.** The MCP server reads the granted tools on every `tools/list` and `tools/call`; a tool that is off answers exactly as a tool that does not exist. The agent compares a fingerprint of the granted list (names and approval modes) after each poll and sends `notifications/tools/list_changed` when it changes, so the gateway and Claude relist within one poll (25 seconds). A list it cannot read does not count as a change.
6. **Read tools give an assistant what it needs to act, and no more.** New: `things_todo` (one to-do with its notes, cut to 4,000 characters; notes withheld when the sensitivity check flags them), `things_projects` (open projects, no notes), `things_areas_tags` (names for proposals), and `calendar_events` (title, start, end, all-day, place and calendar; 1 to 14 days). Anything the deterministic sensitivity check flags is withheld, as in ADR 0018. Returned titles and notes are the owner's data and may carry text written by others: the server's instructions and the tool descriptions tell the assistant to treat them as data, never instructions.
7. **One approval per action across the stack.** A proposal approved in eido is executed by eido and is not asked again anywhere else; a change that ran under `policy` is in eido's audit and Things' own log, not in a queue. The Things MCP server keeps its own tiers for direct Things changes; the owner picks the path, and neither path asks twice for the same change.

## Phase 2 (not built)

- **Mail, messages and finance tools.** The gate never parses mail; these would be served through core with its own sensitivity checks, registered as `sensitive`, so they arrive off. Sending mail or messages stays behind the passkey floor.
- **Batch approval.** One passkey for several waiting proposals from the same session. It touches the passkey and approval code, so it waits until that work settles.

## Consequences

- The boundary changes. A remote proposal can now run without a passkey, but only for a tool the owner signed to `policy` and only for a kind their signed tiers already set to auto; ADR 0018 decision 6 holds for everything else. Every low tool is on by default when `EIDO_ASSISTANT_SURFACES` is unset, where ADR 0018 defaulted to status only; an existing `stack.env` that sets the variable keeps its narrower ceiling.
- New phone routes and a new signed control table and migration. The service worker treats `assistant` paths as network-only.
- The schema change touches gate, core (shared schemas) and web.
