import type { DatabaseSync } from "node:sqlite"
import type { GateSettingsTools } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { verifyChain } from "./audit"
import { canonicalize, payloadHash } from "./canonical"
import { openControlDb } from "./control-db"
import { preparePolicyChange, setPolicyOverrides } from "./policy"
import {
  SETTINGS_TOOLS_TARGET,
  SettingsToolsInvalid,
  SettingsToolsUnverified,
  approvedSettingsTools,
  checkedSettingsTools,
  prepareSettingsTools,
  setSettingsTools,
} from "./settings-tools"
import { auditRows, controlAuthorization } from "./test-fixtures"

const FIRST: GateSettingsTools = {
  tools: [
    { name: "inference_route_prepare", enabled: false, approval: "signed" },
  ],
}
const SECOND: GateSettingsTools = {
  tools: [
    { name: "file_roots_prepare", enabled: true, approval: "signed" },
    { name: "docs", enabled: false, approval: "none" },
  ],
}

function signedSet(db: DatabaseSync, table: GateSettingsTools): void {
  const prepared = prepareSettingsTools(db, table)
  setSettingsTools(db, table, controlAuthorization(db, prepared))
}

describe("checkedSettingsTools", () => {
  it.each([
    ["an extra field", { tools: [], extra: 1 }],
    ["a missing list", {}],
    [
      "an unknown approval",
      { tools: [{ name: "docs", enabled: true, approval: "maybe" }] },
    ],
    [
      "a name that is not snake case",
      { tools: [{ name: "Docs-Read", enabled: true, approval: "none" }] },
    ],
  ])("refuses %s", (_name, value) => {
    expect(() => checkedSettingsTools(value)).toThrow(SettingsToolsInvalid)
  })

  it("refuses a tool listed twice", () => {
    expect(() =>
      checkedSettingsTools({
        tools: [
          { name: "docs", enabled: true, approval: "none" },
          { name: "docs", enabled: false, approval: "none" },
        ],
      })
    ).toThrow("a tool is listed twice")
  })

  it.each([
    "passkey_revoke",
    "permission_override_set",
    "money_move",
    "permanent_delete",
    "update_install",
  ])(
    "refuses the forbidden tool %s, so no signed table can turn it on",
    (name) => {
      expect(() =>
        checkedSettingsTools({
          tools: [{ name, enabled: true, approval: "signed" }],
        })
      ).toThrow("a tool that is never offered is named")
    }
  )
})

describe("signed tool limits", () => {
  it("serves an empty table when none is stored", () => {
    const db = openControlDb(":memory:")
    expect(approvedSettingsTools(db)).toEqual({ tools: [] })
    db.close()
  })

  it("prepares a policy.set ceremony on settings-tools and changes nothing", () => {
    const db = openControlDb(":memory:")
    const prepared = prepareSettingsTools(db, FIRST)
    expect(prepared).toMatchObject({
      purpose: "policy.set",
      target: SETTINGS_TOOLS_TARGET,
      payloadHash: payloadHash(FIRST),
      table: FIRST,
    })
    expect(approvedSettingsTools(db)).toEqual({ tools: [] })
    expect(auditRows(db)).toEqual([])
    db.close()
  })

  it("replaces the whole table, audits a hash-only approver row and serves it back", () => {
    const db = openControlDb(":memory:")
    signedSet(db, FIRST)
    expect(approvedSettingsTools(db)).toEqual(FIRST)
    signedSet(db, SECOND)
    expect(approvedSettingsTools(db)).toEqual(SECOND)
    const rows = auditRows(db)
    expect(rows.map((r) => [r.actor, r.action, r.target])).toEqual([
      ["approver", "settings.tools.changed", SETTINGS_TOOLS_TARGET],
      ["approver", "settings.tools.changed", SETTINGS_TOOLS_TARGET],
    ])
    expect(JSON.stringify(rows)).not.toContain("file_roots_prepare")
    expect(verifyChain(db).ok).toBe(true)
    db.close()
  })

  it("refuses an unsigned change and leaves the stored table and the log as they were", () => {
    const db = openControlDb(":memory:")
    signedSet(db, FIRST)
    const before = auditRows(db)
    expect(() => setSettingsTools(db, SECOND)).toThrow(
      "control approval refused"
    )
    expect(approvedSettingsTools(db)).toEqual(FIRST)
    expect(auditRows(db)).toEqual(before)
    db.close()
  })

  it("refuses a table that differs from the signed one", () => {
    const db = openControlDb(":memory:")
    const authorization = controlAuthorization(
      db,
      prepareSettingsTools(db, FIRST)
    )
    expect(() => setSettingsTools(db, SECOND, authorization)).toThrow(
      "control approval refused"
    )
    expect(approvedSettingsTools(db)).toEqual({ tools: [] })
    db.close()
  })

  it("refuses a replayed approval and an approval signed for another target", () => {
    const db = openControlDb(":memory:")
    const authorization = controlAuthorization(
      db,
      prepareSettingsTools(db, FIRST)
    )
    setSettingsTools(db, FIRST, authorization)
    expect(() => setSettingsTools(db, FIRST, authorization)).toThrow(
      "control approval refused"
    )
    const policy = preparePolicyChange(db, { version: 1, tiers: {} })
    expect(() =>
      setSettingsTools(db, SECOND, controlAuthorization(db, policy))
    ).toThrow("control approval refused")
    expect(approvedSettingsTools(db)).toEqual(FIRST)
    db.close()
  })

  it("is unverified when the stored row is edited without a ceremony", () => {
    const db = openControlDb(":memory:")
    signedSet(db, FIRST)
    db.prepare(
      "UPDATE approved_settings_tools SET payload_json = ?, payload_hash = ?"
    ).run(canonicalize(SECOND), payloadHash(SECOND))
    expect(() => approvedSettingsTools(db)).toThrow(SettingsToolsUnverified)
    db.close()
  })

  it("is unverified when the stored row names a forbidden tool", () => {
    const db = openControlDb(":memory:")
    signedSet(db, FIRST)
    const forbidden = {
      tools: [{ name: "money_move", enabled: true, approval: "none" }],
    }
    db.prepare(
      "UPDATE approved_settings_tools SET payload_json = ?, payload_hash = ?"
    ).run(canonicalize(forbidden), payloadHash(forbidden))
    expect(() => approvedSettingsTools(db)).toThrow(SettingsToolsUnverified)
    db.close()
  })

  it("is unverified when an older signed table is restored over a newer one", () => {
    const db = openControlDb(":memory:")
    signedSet(db, FIRST)
    const old = db
      .prepare("SELECT approval_id FROM approved_settings_tools")
      .get()
    signedSet(db, SECOND)
    db.prepare(
      "UPDATE approved_settings_tools SET payload_json = ?, payload_hash = ?, approval_id = ?"
    ).run(canonicalize(FIRST), payloadHash(FIRST), String(old?.["approval_id"]))
    expect(() => approvedSettingsTools(db)).toThrow(SettingsToolsUnverified)
    db.close()
  })

  it("is unverified when the row borrows a used approval for another target", () => {
    const db = openControlDb(":memory:")
    const change = { version: 1, tiers: {} }
    const policy = preparePolicyChange(db, change)
    setPolicyOverrides(db, change, "owner", controlAuthorization(db, policy))
    db.prepare(
      "INSERT INTO approved_settings_tools (singleton, payload_json, payload_hash, approval_id) VALUES (1, ?, ?, ?)"
    ).run(canonicalize(SECOND), payloadHash(SECOND), policy.id)
    expect(() => approvedSettingsTools(db)).toThrow(SettingsToolsUnverified)
    db.close()
  })
})
