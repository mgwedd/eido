import type { DatabaseSync } from "node:sqlite"
import { validateGateAssistantAccess } from "@eido/schemas"
import type {
  AssistantSurface,
  GateAssistantAccess,
  GateAssistantEmailRules,
  GateAssistantAccessView,
} from "@eido/schemas"
import { append } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { ControlStateError, withControlView } from "../control-checkpoint"
import {
  approvedControlValue,
  controlApprovalChallenge,
  prepareControlApproval,
  withControlApproval,
} from "../control-approvals"
import type { ControlAuthorization } from "../control-approvals"
import { SUGGESTED_EMAIL_RULES, checkedEmailRules } from "./email-rules"
import { ASSISTANT_TOOLS } from "./tools"
import type { AssistantTool, ProposalApproval } from "./tools"

// The owner-signed access table of the remote assistant connector (ADR 0019): per tool, whether
// a remote client may see and call it, and how a proposal tool's proposals are approved. Every
// change is one signed policy.set ceremony on target assistant-access, stored and re-verified the
// way the settings toolkit's limits are (ADR 0015), so neither the relay, a remote client nor
// the model can widen what the connector offers.
//
// A tool the table does not name keeps its default, which follows its sensitivity: a
// low-sensitivity tool is on, a sensitive one is off until the owner signs it on. A stored table
// that fails verification is never trusted: the connector then offers the status tools only.

export const ASSISTANT_ACCESS_TARGET = "assistant-access"
const ACTION = "assistant.access.changed"

/** A table the gate refuses to prepare or store. The message is safe to show the owner. */
export class AssistantAccessInvalid extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AssistantAccessInvalid"
  }
}

/** A stored table that no longer matches its signed approval, so it is not served. */
export class AssistantAccessUnverified extends Error {
  constructor() {
    super("the stored assistant access does not match its signed approval")
    this.name = "AssistantAccessUnverified"
  }
}

/** One tool as the connector offers it now. */
export type ToolGrant = {
  tool: AssistantTool
  approval: ProposalApproval
  /** The signed rules, only with `rules`. */
  emailRules?: GateAssistantEmailRules
}

/** Whether the tool is on when the signed table does not name it. */
export function defaultEnabled(tool: AssistantTool): boolean {
  return tool.sensitivity === "low"
}

/**
 * Parses a table for storing: the schema, each tool named once, only tools this gate offers,
 * and an approval mode only on a tool that proposes. `rules` needs the email rules beside it, so
 * the owner signs both together.
 */
export function checkedAssistantAccess(
  value: unknown,
  tools: readonly AssistantTool[] = ASSISTANT_TOOLS
): GateAssistantAccess {
  const parsed = validateGateAssistantAccess(value)
  if (!parsed.ok)
    throw new AssistantAccessInvalid(
      `invalid assistant access: ${parsed.errors.slice(0, 3).join("; ")}`
    )
  const names = parsed.value.tools.map((entry) => entry.name)
  if (new Set(names).size !== names.length)
    throw new AssistantAccessInvalid(
      "invalid assistant access: a tool is listed twice"
    )
  for (const entry of parsed.value.tools) {
    const tool = tools.find((candidate) => candidate.name === entry.name)
    if (tool === undefined)
      throw new AssistantAccessInvalid(
        `invalid assistant access: eido offers no tool named ${entry.name}`
      )
    if (entry.approval !== undefined && tool.readOnly)
      throw new AssistantAccessInvalid(
        `invalid assistant access: ${entry.name} proposes nothing, so it takes no approval mode`
      )
    if (entry.approval === "auto" && tool.followsPolicy !== true)
      throw new AssistantAccessInvalid(
        `invalid assistant access: ${entry.name} cannot run without asking`
      )
    if (tool.emailRules === true && entry.approval === "policy")
      throw new AssistantAccessInvalid(
        `invalid assistant access: ${entry.name} takes only each or rules`
      )
    if (entry.approval === "rules" && tool.emailRules !== true)
      throw new AssistantAccessInvalid(
        `invalid assistant access: ${entry.name} has no email rules`
      )
    if (entry.approval === "rules" && parsed.value.email === undefined)
      throw new AssistantAccessInvalid(
        "invalid assistant access: the email rules are missing"
      )
  }
  if (parsed.value.email !== undefined)
    try {
      checkedEmailRules(parsed.value.email)
    } catch (error) {
      throw new AssistantAccessInvalid(
        `invalid assistant access: ${error instanceof Error ? error.message : "bad email rules"}`
      )
    }
  return parsed.value
}

/** Prepares the signed ceremony over exactly this table; the table is the whole replacement. */
export function prepareAssistantAccess(db: DatabaseSync, value: unknown) {
  const table = checkedAssistantAccess(value)
  const prepared = prepareControlApproval(
    db,
    "policy.set",
    ASSISTANT_ACCESS_TARGET,
    table
  )
  return { ...prepared, challenge: controlApprovalChallenge(prepared), table }
}

/** Replaces the stored table only inside a verified, single-use owner approval of this exact table. */
export function setAssistantAccess(
  db: DatabaseSync,
  value: unknown,
  authorization?: ControlAuthorization
): void {
  const table = checkedAssistantAccess(value)
  const hash = payloadHash(table)
  withControlApproval(
    db,
    "policy.set",
    ASSISTANT_ACCESS_TARGET,
    hash,
    authorization,
    (approvalRefHash, approvalId) => {
      db.prepare(
        "INSERT INTO approved_assistant_access (singleton, payload_json, payload_hash, approval_id) VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET payload_json = excluded.payload_json, payload_hash = excluded.payload_hash, approval_id = excluded.approval_id"
      ).run(canonicalize(table), hash, approvalId)
      const audit = append(db, {
        actor: "approver",
        action: ACTION,
        target: ASSISTANT_ACCESS_TARGET,
        detailHash: payloadHash({ accessHash: hash, approvalRefHash }),
      })
      return { result: undefined, auditSeq: audit.seq }
    }
  )
}

/**
 * The approved table, re-verified against its signed approval, its audit row and the chain on
 * every call. No stored table is an empty one (every tool keeps its default). A stored table that
 * is tampered, unanchored, replaced out of ceremony or stale throws `AssistantAccessUnverified`,
 * and an unverified control state throws `ControlStateError`. Entries naming a tool this gate no
 * longer offers are kept as signed and ignored by `grantedTools`.
 */
export function approvedAssistantAccess(db: DatabaseSync): GateAssistantAccess {
  return withControlView(db, (view) => {
    const row = db
      .prepare(
        "SELECT payload_json, payload_hash, approval_id FROM approved_assistant_access WHERE singleton = 1"
      )
      .get()
    if (row === undefined) return { tools: [] }
    const approvalId = String(row["approval_id"])
    try {
      if (view !== undefined && !view.approvalAnchored(approvalId))
        throw new AssistantAccessUnverified()
      const parsed = validateGateAssistantAccess(
        JSON.parse(String(row["payload_json"]))
      )
      if (!parsed.ok) throw new AssistantAccessUnverified()
      const table = parsed.value
      const hash = payloadHash(table)
      const latest = db
        .prepare(
          "SELECT id FROM control_approvals WHERE purpose = 'policy.set' AND target = ? AND used_at IS NOT NULL ORDER BY audit_seq DESC LIMIT 1"
        )
        .get(ASSISTANT_ACCESS_TARGET)
      if (
        canonicalize(table) !== row["payload_json"] ||
        hash !== row["payload_hash"] ||
        latest?.["id"] !== approvalId ||
        !approvedControlValue(
          db,
          approvalId,
          "policy.set",
          ASSISTANT_ACCESS_TARGET,
          hash,
          ACTION,
          (approvalRefHash) =>
            payloadHash({ accessHash: hash, approvalRefHash })
        )
      )
        throw new AssistantAccessUnverified()
      return table
    } catch (error) {
      if (error instanceof ControlStateError) throw error
      throw new AssistantAccessUnverified()
    }
  })
}

type Effective = {
  verified: boolean
  table: GateAssistantAccess
  entries: readonly {
    tool: AssistantTool
    enabled: boolean
    approval: ProposalApproval
    /** The tool's connector is not on, so the tool is not offered whatever the table says. */
    connectorOff: boolean
  }[]
}

/** The connectors that are on now: pinned and enabled. A never-pinned connector has no row. */
function connectorsOn(db: DatabaseSync): ReadonlySet<string> {
  return new Set(
    db
      .prepare("SELECT name FROM connectors WHERE enabled = 1")
      .all()
      .map((row) => String(row["name"]))
  )
}

function effective(
  db: DatabaseSync,
  ceiling: readonly AssistantSurface[],
  tools: readonly AssistantTool[]
): Effective {
  let table: GateAssistantAccess
  let verified = true
  try {
    table = approvedAssistantAccess(db)
  } catch {
    table = { tools: [] }
    verified = false
  }
  const on = connectorsOn(db)
  const entries = tools.map((tool) => {
    const signed = table.tools.find((entry) => entry.name === tool.name)
    const allowed = verified
      ? (signed?.enabled ?? defaultEnabled(tool))
      : tool.surface === "status"
    return {
      tool,
      // The Mac-local ceiling (EIDO_ASSISTANT_SURFACES) is the most the table can turn on.
      enabled: allowed && ceiling.includes(tool.surface),
      approval:
        verified && !tool.readOnly ? (signed?.approval ?? "each") : "each",
      connectorOff:
        tool.connector !== undefined &&
        ![tool.connector].flat().some((name) => on.has(name)),
    }
  })
  return { verified, table, entries }
}

/**
 * The tools the connector offers right now, in catalogue order, with their approval mode. A tool
 * the table turns on is still left out while its own eido connector is off, so a remote client is
 * never offered a tool whose every call would fail; it appears once the connector is on, and the
 * agent's fingerprint check announces the change.
 */
export function grantedTools(
  db: DatabaseSync,
  ceiling: readonly AssistantSurface[],
  tools: readonly AssistantTool[] = ASSISTANT_TOOLS
): readonly ToolGrant[] {
  const { table, entries } = effective(db, ceiling, tools)
  return entries
    .filter((entry) => entry.enabled && !entry.connectorOff)
    .map((entry) => ({
      tool: entry.tool,
      approval: entry.approval,
      ...(entry.approval === "rules" && table.email !== undefined
        ? { emailRules: table.email }
        : {}),
    }))
}

/** `GET /assistant/access`: every tool, its default and its effective access. No content. */
export function assistantAccessView(
  db: DatabaseSync,
  ceiling: readonly AssistantSurface[],
  tools: readonly AssistantTool[] = ASSISTANT_TOOLS
): GateAssistantAccessView {
  const { verified, table, entries } = effective(db, ceiling, tools)
  return {
    verified,
    table,
    emailRules: table.email ?? SUGGESTED_EMAIL_RULES,
    tools: entries.map(({ tool, enabled, approval, connectorOff }) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      group: tool.group,
      sensitivity: tool.sensitivity,
      readOnly: tool.readOnly,
      defaultEnabled: defaultEnabled(tool) && ceiling.includes(tool.surface),
      enabled,
      ...(tool.readOnly ? {} : { approval }),
      ...(tool.followsPolicy === true ? { autoAllowed: true } : {}),
      ...(tool.emailRules === true ? { rulesAllowed: true } : {}),
      ...(connectorOff ? { connectorOff: true } : {}),
    })),
  }
}
