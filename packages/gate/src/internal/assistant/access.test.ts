import type { DatabaseSync } from "node:sqlite"
import type { AssistantSurface, GateAssistantAccess } from "@eido/schemas"
import {
  ASSISTANT_SURFACES,
  validateGateAssistantAccessView,
} from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { verifyChain } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { openControlDb } from "../control-db"
import { preparePolicyChange, setPolicyOverrides } from "../policy"
import {
  auditRows,
  CALENDAR_OPS,
  controlAuthorization,
  manifest,
  signedPin,
  THINGS_OPS,
} from "../test-fixtures"
import {
  ASSISTANT_ACCESS_TARGET,
  AssistantAccessInvalid,
  AssistantAccessUnverified,
  approvedAssistantAccess,
  assistantAccessView,
  checkedAssistantAccess,
  grantedTools,
  prepareAssistantAccess,
  setAssistantAccess,
} from "./access"
import { ASSISTANT_TOOLS } from "./tools"
import type { AssistantTool } from "./tools"

const ALL: readonly AssistantSurface[] = ASSISTANT_SURFACES

const WALL_OFF: GateAssistantAccess = {
  tools: [
    { name: "calendar_events", enabled: false },
    { name: "propose_things_todo", enabled: true, approval: "policy" },
  ],
}
const OTHER: GateAssistantAccess = {
  tools: [{ name: "things_todo", enabled: false }],
}

function signedSet(db: DatabaseSync, table: GateAssistantAccess): void {
  const prepared = prepareAssistantAccess(db, table)
  setAssistantAccess(db, table, controlAuthorization(db, prepared))
}

/** A control db with the Things and Apple connectors pinned and on, as after setup on the Mac. */
function openDb(): DatabaseSync {
  const db = openControlDb(":memory:")
  signedPin(db, manifest("things", THINGS_OPS))
  signedPin(db, manifest("apple-eventkit", CALENDAR_OPS))
  return db
}

const names = (db: DatabaseSync, ceiling = ALL) =>
  grantedTools(db, ceiling).map((grant) => grant.tool.name)

describe("checkedAssistantAccess", () => {
  it.each([
    ["an extra field", { tools: [], extra: 1 }],
    ["a missing list", {}],
    [
      "an unknown approval mode",
      { tools: [{ name: "propose_reminder", enabled: true, approval: "x" }] },
    ],
  ])("refuses %s", (_name, value) => {
    expect(() => checkedAssistantAccess(value)).toThrow(AssistantAccessInvalid)
  })

  it("refuses a tool listed twice, a tool eido does not offer, and a mode on a read", () => {
    expect(() =>
      checkedAssistantAccess({
        tools: [
          { name: "things_list", enabled: true },
          { name: "things_list", enabled: false },
        ],
      })
    ).toThrow("a tool is listed twice")
    expect(() =>
      checkedAssistantAccess({ tools: [{ name: "send_mail", enabled: true }] })
    ).toThrow("eido offers no tool named send_mail")
    expect(() =>
      checkedAssistantAccess({
        tools: [{ name: "things_list", enabled: true, approval: "policy" }],
      })
    ).toThrow("proposes nothing")
  })
})

describe("defaults", () => {
  it("offers every low-sensitivity tool when nothing is signed, each proposal asking for the passkey", () => {
    const db = openDb()
    expect(approvedAssistantAccess(db)).toEqual({ tools: [] })
    expect(names(db)).toEqual(
      ASSISTANT_TOOLS.filter(
        (tool) =>
          ![
            "reply_tracking",
            "ask_local",
            "summarize_mail",
            "needs_attention",
            "propose_email",
          ].includes(tool.name)
      ).map((tool) => tool.name)
    )
    for (const grant of grantedTools(db, ALL))
      expect(grant.approval).toBe("each")
    db.close()
  })

  it("keeps a sensitive tool off until the owner signs it on", () => {
    const db = openDb()
    const base = ASSISTANT_TOOLS.find((tool) => tool.name === "things_list")
    if (base === undefined) throw new Error("no things_list")
    const mail: AssistantTool = {
      ...base,
      name: "mail_search",
      sensitivity: "sensitive",
    }
    const catalogue = [...ASSISTANT_TOOLS, mail]
    expect(
      grantedTools(db, ALL, catalogue).map((grant) => grant.tool.name)
    ).not.toContain("mail_search")
    const view = assistantAccessView(db, ALL, catalogue).tools.find(
      (tool) => tool.name === "mail_search"
    )
    expect(view).toMatchObject({
      defaultEnabled: false,
      enabled: false,
      sensitivity: "sensitive",
    })
    db.close()
  })

  it("never offers more than the Mac-local ceiling, whatever is signed", () => {
    const db = openDb()
    signedSet(db, { tools: [{ name: "calendar_events", enabled: true }] })
    expect(names(db, ["status"])).toEqual([
      "approvals_waiting",
      "connector_health",
    ])
    db.close()
  })
})

describe("signed access", () => {
  it("serves a view of the whole catalogue that fits its schema", () => {
    // The schema bounds each field the web page reads, a tool's description among them.
    const db = openControlDb(":memory:")
    const checked = validateGateAssistantAccessView(
      assistantAccessView(db, ALL)
    )
    expect(checked.ok ? [] : checked.errors).toEqual([])
    db.close()
  })

  it("prepares a policy.set ceremony on assistant-access and changes nothing", () => {
    const db = openDb()
    const prepared = prepareAssistantAccess(db, WALL_OFF)
    expect(prepared).toMatchObject({
      purpose: "policy.set",
      target: ASSISTANT_ACCESS_TARGET,
      payloadHash: payloadHash(WALL_OFF),
      table: WALL_OFF,
    })
    expect(names(db)).toContain("calendar_events")
    expect(auditRows(db).map((row) => row.action)).toEqual([
      "connector.pinned",
      "connector.pinned",
    ])
    db.close()
  })

  it("walls a tool off, sets a proposal to policy, and audits hashes only", () => {
    const db = openDb()
    signedSet(db, WALL_OFF)
    expect(approvedAssistantAccess(db)).toEqual(WALL_OFF)
    expect(names(db)).not.toContain("calendar_events")
    const grants = grantedTools(db, ALL)
    expect(
      grants.find((grant) => grant.tool.name === "propose_things_todo")
    ).toMatchObject({ approval: "policy" })
    expect(
      grants.find((grant) => grant.tool.name === "propose_reminder")
    ).toMatchObject({ approval: "each" })
    const rows = auditRows(db).filter(
      (row) => row.action !== "connector.pinned"
    )
    expect(rows.map((r) => [r.actor, r.action, r.target])).toEqual([
      ["approver", "assistant.access.changed", ASSISTANT_ACCESS_TARGET],
    ])
    expect(JSON.stringify(rows)).not.toContain("calendar_events")
    expect(verifyChain(db).ok).toBe(true)
    const view = assistantAccessView(db, ALL)
    expect(view.verified).toBe(true)
    expect(
      view.tools.find((tool) => tool.name === "calendar_events")
    ).toMatchObject({ enabled: false, defaultEnabled: true })
    db.close()
  })

  it("refuses an unsigned change, a table other than the signed one, and a replay", () => {
    const db = openDb()
    signedSet(db, WALL_OFF)
    const before = auditRows(db)
    expect(() => setAssistantAccess(db, OTHER)).toThrow(
      "control approval refused"
    )
    const authorization = controlAuthorization(
      db,
      prepareAssistantAccess(db, OTHER)
    )
    expect(() => setAssistantAccess(db, WALL_OFF, authorization)).toThrow(
      "control approval refused"
    )
    expect(approvedAssistantAccess(db)).toEqual(WALL_OFF)
    expect(auditRows(db)).toEqual(before)
    setAssistantAccess(db, OTHER, authorization)
    expect(() => setAssistantAccess(db, OTHER, authorization)).toThrow(
      "control approval refused"
    )
    db.close()
  })

  it("refuses an approval signed for another target", () => {
    const db = openDb()
    const policy = preparePolicyChange(db, { version: 1, tiers: {} })
    expect(() =>
      setAssistantAccess(db, WALL_OFF, controlAuthorization(db, policy))
    ).toThrow("control approval refused")
    db.close()
  })
})

describe("an unverified table", () => {
  it("is refused when edited without a ceremony, and the connector falls back to status only", () => {
    const db = openDb()
    signedSet(db, WALL_OFF)
    const widened: GateAssistantAccess = {
      tools: [
        { name: "propose_things_complete", enabled: true, approval: "policy" },
      ],
    }
    db.prepare(
      "UPDATE approved_assistant_access SET payload_json = ?, payload_hash = ?"
    ).run(canonicalize(widened), payloadHash(widened))
    expect(() => approvedAssistantAccess(db)).toThrow(AssistantAccessUnverified)
    expect(names(db)).toEqual(["approvals_waiting", "connector_health"])
    expect(assistantAccessView(db, ALL).verified).toBe(false)
    db.close()
  })

  it("is refused when an older signed table is restored over a newer one", () => {
    const db = openDb()
    signedSet(db, WALL_OFF)
    const old = db
      .prepare("SELECT approval_id FROM approved_assistant_access")
      .get()
    signedSet(db, OTHER)
    db.prepare(
      "UPDATE approved_assistant_access SET payload_json = ?, payload_hash = ?, approval_id = ?"
    ).run(
      canonicalize(WALL_OFF),
      payloadHash(WALL_OFF),
      String(old?.["approval_id"])
    )
    expect(() => approvedAssistantAccess(db)).toThrow(AssistantAccessUnverified)
    db.close()
  })

  it("is refused when the row borrows a used approval for another target", () => {
    const db = openDb()
    const change = { version: 1, tiers: {} }
    const policy = preparePolicyChange(db, change)
    setPolicyOverrides(db, change, "owner", controlAuthorization(db, policy))
    db.prepare(
      "INSERT INTO approved_assistant_access (singleton, payload_json, payload_hash, approval_id) VALUES (1, ?, ?, ?)"
    ).run(canonicalize(WALL_OFF), payloadHash(WALL_OFF), policy.id)
    expect(() => approvedAssistantAccess(db)).toThrow(AssistantAccessUnverified)
    db.close()
  })
})

describe("a tool whose connector is off", () => {
  const thingsTools = ASSISTANT_TOOLS.filter(
    (tool) => tool.connector === "things"
  ).map((tool) => tool.name)
  const appleTools = ASSISTANT_TOOLS.filter(
    (tool) => tool.connector === "apple-eventkit"
  ).map((tool) => tool.name)

  it("is not offered while the connector was never set up, and the view says why", () => {
    const db = openControlDb(":memory:")
    signedPin(db, manifest("things", THINGS_OPS))
    const offered = names(db)
    for (const name of thingsTools) expect(offered).toContain(name)
    for (const name of appleTools) expect(offered).not.toContain(name)
    const view = assistantAccessView(db, ALL)
    expect(
      view.tools.find((tool) => tool.name === "calendar_events")
    ).toMatchObject({ enabled: true, connectorOff: true })
    expect(
      view.tools.find((tool) => tool.name === "things_list")
    ).not.toHaveProperty("connectorOff")
    expect(
      view.tools.find((tool) => tool.name === "connector_health")
    ).not.toHaveProperty("connectorOff")
    db.close()
  })

  it("is not offered while the connector is disabled, and comes back when it is on", () => {
    const db = openDb()
    db.prepare("UPDATE connectors SET enabled = 0 WHERE name = 'things'").run()
    const off = names(db)
    for (const name of thingsTools) expect(off).not.toContain(name)
    expect(off).toContain("calendar_events")
    expect(off).toContain("connector_health")
    db.prepare("UPDATE connectors SET enabled = 1 WHERE name = 'things'").run()
    const on = names(db)
    for (const name of thingsTools) expect(on).toContain(name)
    db.close()
  })

  it("names a connector on every tool that reads or proposes through one", () => {
    // Status tools and proposal_status read the gate's own tables; reply tracking, answers and
    // the mail summaries ask core.
    for (const tool of ASSISTANT_TOOLS)
      expect(tool.connector === undefined).toBe(
        tool.name === "proposal_status" ||
          ["status", "replies", "answers", "mail_summaries"].includes(
            tool.surface
          )
      )
  })
})
