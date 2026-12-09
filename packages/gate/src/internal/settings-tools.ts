import type { DatabaseSync } from "node:sqlite"
import {
  FORBIDDEN_SETTINGS_TOOLS,
  validateGateSettingsTools,
} from "@eido/schemas"
import type { GateSettingsTools } from "@eido/schemas"
import { append } from "./audit"
import { canonicalize, payloadHash } from "./canonical"
import { ControlStateError, withControlView } from "./control-checkpoint"
import {
  approvedControlValue,
  controlApprovalChallenge,
  prepareControlApproval,
  withControlApproval,
} from "./control-approvals"
import type { ControlAuthorization } from "./control-approvals"

// The owner-signed limits of the settings toolkit (ADR 0015): per tool, enabled and the approval
// a proposal needs. Every change is one signed policy.set ceremony on this target, stored and
// re-verified the way the inference routes are, so neither core nor the model can loosen a limit:
// an unsigned, replayed, tampered or superseded table is never served.

export const SETTINGS_TOOLS_TARGET = "settings-tools"
const ACTION = "settings.tools.changed"

/** A table the gate refuses to prepare or store. The message is safe to show the owner. */
export class SettingsToolsInvalid extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SettingsToolsInvalid"
  }
}

/** A stored table that no longer matches its signed approval, so it is not served. */
export class SettingsToolsUnverified extends Error {
  constructor() {
    super("the stored tool limits do not match their signed approval")
    this.name = "SettingsToolsUnverified"
  }
}

/** Parses a table: the schema, each tool named once, and no tool that is never offered. */
export function checkedSettingsTools(value: unknown): GateSettingsTools {
  const parsed = validateGateSettingsTools(value)
  if (!parsed.ok)
    throw new SettingsToolsInvalid(
      `invalid tool limits: ${parsed.errors.slice(0, 3).join("; ")}`
    )
  const names = parsed.value.tools.map((tool) => tool.name)
  if (new Set(names).size !== names.length)
    throw new SettingsToolsInvalid(
      "invalid tool limits: a tool is listed twice"
    )
  const forbidden: readonly string[] = FORBIDDEN_SETTINGS_TOOLS
  if (names.some((name) => forbidden.includes(name)))
    throw new SettingsToolsInvalid(
      "invalid tool limits: a tool that is never offered is named"
    )
  return parsed.value
}

/** Prepares the signed ceremony over exactly this table; the table is the whole replacement. */
export function prepareSettingsTools(db: DatabaseSync, value: unknown) {
  const table = checkedSettingsTools(value)
  const prepared = prepareControlApproval(
    db,
    "policy.set",
    SETTINGS_TOOLS_TARGET,
    table
  )
  return { ...prepared, challenge: controlApprovalChallenge(prepared), table }
}

/** Replaces the stored table only inside a verified, single-use owner approval of this exact table. */
export function setSettingsTools(
  db: DatabaseSync,
  value: unknown,
  authorization?: ControlAuthorization
): void {
  const table = checkedSettingsTools(value)
  const hash = payloadHash(table)
  withControlApproval(
    db,
    "policy.set",
    SETTINGS_TOOLS_TARGET,
    hash,
    authorization,
    (approvalRefHash, approvalId) => {
      db.prepare(
        "INSERT INTO approved_settings_tools (singleton, payload_json, payload_hash, approval_id) VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET payload_json = excluded.payload_json, payload_hash = excluded.payload_hash, approval_id = excluded.approval_id"
      ).run(canonicalize(table), hash, approvalId)
      const audit = append(db, {
        actor: "approver",
        action: ACTION,
        target: SETTINGS_TOOLS_TARGET,
        detailHash: payloadHash({ toolsHash: hash, approvalRefHash }),
      })
      return { result: undefined, auditSeq: audit.seq }
    }
  )
}

/**
 * The approved table, re-verified against its signed approval, its audit row and the chain on
 * every call. No stored table is an empty one (every tool keeps its shipped default). A stored
 * table that is tampered, unanchored, replaced out of ceremony or stale throws
 * `SettingsToolsUnverified`, and an unverified control state throws `ControlStateError`.
 */
export function approvedSettingsTools(db: DatabaseSync): GateSettingsTools {
  return withControlView(db, (view) => {
    const row = db
      .prepare(
        "SELECT payload_json, payload_hash, approval_id FROM approved_settings_tools WHERE singleton = 1"
      )
      .get()
    if (row === undefined) return { tools: [] }
    const approvalId = String(row["approval_id"])
    try {
      if (view !== undefined && !view.approvalAnchored(approvalId))
        throw new SettingsToolsUnverified()
      const table = checkedSettingsTools(
        JSON.parse(String(row["payload_json"]))
      )
      const hash = payloadHash(table)
      const latest = db
        .prepare(
          "SELECT id FROM control_approvals WHERE purpose = 'policy.set' AND target = ? AND used_at IS NOT NULL ORDER BY audit_seq DESC LIMIT 1"
        )
        .get(SETTINGS_TOOLS_TARGET)
      if (
        canonicalize(table) !== row["payload_json"] ||
        hash !== row["payload_hash"] ||
        latest?.["id"] !== approvalId ||
        !approvedControlValue(
          db,
          approvalId,
          "policy.set",
          SETTINGS_TOOLS_TARGET,
          hash,
          ACTION,
          (approvalRefHash) => payloadHash({ toolsHash: hash, approvalRefHash })
        )
      )
        throw new SettingsToolsUnverified()
      return table
    } catch (error) {
      if (error instanceof ControlStateError) throw error
      throw new SettingsToolsUnverified()
    }
  })
}
