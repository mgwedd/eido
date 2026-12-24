import type { DatabaseSync } from "node:sqlite"
import type { AssistantSurface, GateAssistantAccess } from "@eido/schemas"
import { ASSISTANT_SURFACES } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { oldAssistantAccess } from "../access/old-settings"
import { signedAssistantAccess } from "../access/old-settings.test-support"
import { canonicalize, payloadHash } from "../canonical"
import { openControlDb } from "../control-db"
import { OwnerTableUnverified } from "../owner-table"
import { preparePolicyChange, setPolicyOverrides } from "../policy"
import {
  CALENDAR_OPS,
  controlAuthorization,
  manifest,
  signedPin,
  THINGS_OPS,
} from "../test-fixtures"
import { grantedTools } from "./access"
import { ASSISTANT_TOOLS } from "./tools"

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

/** A control db with the Things and Apple connectors pinned and on, as after setup on the Mac. */
function openDb(): DatabaseSync {
  const db = openControlDb(":memory:")
  signedPin(db, manifest("things", THINGS_OPS))
  signedPin(db, manifest("apple-eventkit", CALENDAR_OPS))
  return db
}

const names = (db: DatabaseSync, ceiling = ALL) =>
  grantedTools(db, ceiling).map((grant) => grant.tool.name)

describe("the tools an earlier table offers", () => {
  it("are the low-sensitivity ones when nothing was signed, each proposal asking", () => {
    const db = openDb()
    expect(names(db)).toEqual(
      ASSISTANT_TOOLS.filter(
        (tool) =>
          !["reply_tracking", "ask_local", "propose_email"].includes(tool.name)
      ).map((tool) => tool.name)
    )
    for (const grant of grantedTools(db, ALL))
      expect(grant.approval).toBe("each")
    db.close()
  })

  it("never go past the Mac-local ceiling, whatever was signed", () => {
    const db = openDb()
    signedAssistantAccess(db, {
      tools: [{ name: "calendar_events", enabled: true }],
    })
    expect(names(db, ["status"])).toEqual([
      "approvals_waiting",
      "connector_health",
    ])
    db.close()
  })

  it("follow a tool turned off and a proposal's mode", () => {
    const db = openDb()
    signedAssistantAccess(db, WALL_OFF)
    expect(names(db)).not.toContain("calendar_events")
    const mode = (name: string) =>
      grantedTools(db, ALL).find((grant) => grant.tool.name === name)?.approval
    expect(mode("propose_things_todo")).toBe("policy")
    expect(mode("propose_reminder")).toBe("each")
    db.close()
  })
})

describe("an earlier table that does not verify", () => {
  it("is refused when edited without a ceremony, and only the status tools are left", () => {
    const db = openDb()
    signedAssistantAccess(db, WALL_OFF)
    db.prepare(
      "UPDATE approved_assistant_access SET payload_json = ?, payload_hash = ?"
    ).run(canonicalize(OTHER), payloadHash(OTHER))
    expect(() => oldAssistantAccess(db)).toThrow(OwnerTableUnverified)
    expect(names(db)).toEqual(["approvals_waiting", "connector_health"])
    db.close()
  })

  it("is refused when an older signed table is restored over a newer one", () => {
    const db = openDb()
    signedAssistantAccess(db, WALL_OFF)
    const old = db
      .prepare("SELECT approval_id FROM approved_assistant_access")
      .get()
    signedAssistantAccess(db, OTHER)
    db.prepare(
      "UPDATE approved_assistant_access SET payload_json = ?, payload_hash = ?, approval_id = ?"
    ).run(
      canonicalize(WALL_OFF),
      payloadHash(WALL_OFF),
      String(old?.["approval_id"])
    )
    expect(() => oldAssistantAccess(db)).toThrow(OwnerTableUnverified)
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
    expect(() => oldAssistantAccess(db)).toThrow(OwnerTableUnverified)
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

  it("is not offered while the connector was never set up", () => {
    const db = openControlDb(":memory:")
    signedPin(db, manifest("things", THINGS_OPS))
    const offered = names(db)
    for (const name of thingsTools) expect(offered).toContain(name)
    for (const name of appleTools) expect(offered).not.toContain(name)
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
    // Status tools and proposal_status read the gate's own tables; reply tracking and answers
    // ask core.
    for (const tool of ASSISTANT_TOOLS)
      expect(tool.connector === undefined).toBe(
        tool.name === "proposal_status" ||
          ["status", "replies", "answers"].includes(tool.surface)
      )
  })
})
