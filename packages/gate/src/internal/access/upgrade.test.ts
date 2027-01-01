import { readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { decide } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { auditRowHash } from "../audit"
import { payloadHash } from "../canonical"
import { ControlDbTooNew, openControlDb } from "../control-db"
import { fileRoots } from "../files/file-roots"
import { ownerTable } from "../owner-table"
import { guardedGate } from "./guarded.test-support"
import type { GuardedGate } from "./guarded.test-support"
import { accessLayers, accessState } from "./layers"
import { OLD_ASSISTANT_ACCESS, OLD_PERMISSIONS } from "./old-settings"

// An owner's Mac on the day it updates: a control database and a protected record written before
// the access rules existed. Both have to verify, or the update would take away every permission.

let gate: GuardedGate
beforeEach(() => {
  gate = guardedGate()
})
afterEach(() => {
  gate.cleanup()
})

/** The value tables as the gate knew them before the access rules, in its order. */
const OLD_VALUES = [
  ["policy", "approved_policy"],
  ["sensitivity", "approved_sensitivity"],
  ["file-roots", "approved_file_roots"],
  ["inference-routes", "approved_inference_routes"],
  ["messages-conversations", "approved_messages_conversations"],
  ["settings-tools", "approved_settings_tools"],
  ["assistant-access", "approved_assistant_access"],
  ["proton-pass", "approved_proton_pass"],
  ["proton-drive", "approved_proton_drive"],
] as const

const text = (value: unknown) => (typeof value === "string" ? value : null)

/** The snapshot hash as the gate worked it out then, for a database with no connector pinned. */
function oldSnapshotHash(db: DatabaseSync): string {
  const values = OLD_VALUES.flatMap(([kind, table]) => {
    const row = db.prepare(`SELECT * FROM ${table}`).get()
    return row === undefined
      ? []
      : [
          {
            kind,
            payloadHash: String(row["payload_hash"]),
            approvalId: String(row["approval_id"]),
          },
        ]
  })
  const head = Number(
    db
      .prepare(
        `SELECT MAX(seq) AS seq FROM audit_log WHERE action IN ('policy.changed', 'files.roots.changed',
           'assistant.access.changed', 'credential.registered')`
      )
      .get()?.["seq"]
  )
  return payloadHash({
    connectors: [],
    values,
    roster: db
      .prepare("SELECT * FROM credentials ORDER BY credential_id")
      .all()
      .map((row) => ({
        credentialId: String(row["credential_id"]),
        publicKey: String(row["public_key"]),
        revoked: row["revoked_at"] !== null,
      })),
    approvals: values
      .map(({ approvalId }) => approvalId)
      .sort()
      .map((id) => {
        const row =
          db.prepare("SELECT * FROM control_approvals WHERE id = ?").get(id) ??
          {}
        const seq = Number(row["audit_seq"])
        return {
          id,
          purpose: String(row["purpose"]),
          target: String(row["target"]),
          payloadHash: String(row["payload_hash"]),
          approvalRefHash: text(row["approval_ref_hash"]),
          auditSeq: seq,
          auditRowHash: auditRowHash(db, seq) ?? null,
        }
      }),
    head: { seq: head, rowHash: auditRowHash(db, head) ?? "" },
  })
}

/** Signs what an owner had, then takes the file back to the version before the access rules. */
function beforeTheUpdate(): void {
  gate.set(ownerTable(OLD_ASSISTANT_ACCESS), {
    tools: [
      { name: "calendar_events", enabled: false },
      { name: "propose_reminder", enabled: true, approval: "each" },
    ],
  })
  gate.set(ownerTable(OLD_PERMISSIONS), {
    version: 1,
    tiers: { "email.archive": "approval" },
  })
  gate.set(fileRoots, {
    roots: [
      {
        id: "notes",
        root: { path: "/srv/notes", dev: "1", ino: "2", trashDir: ".trash" },
      },
    ],
  })
  gate.stop()
  const db = new DatabaseSync(gate.dbPath)
  db.exec(`DROP TABLE control_narrowed; DROP TABLE access_suggestions_declined;
    DROP TABLE approved_access_rules; DROP TABLE tap_approvals;
    DROP TABLE routine_intents;
    DROP TABLE routine_alerts; DROP TABLE routine_suggestions;
    DROP TABLE approved_payloads; DROP TABLE altered_resends; DROP TRIGGER approved_payloads_done;
    DROP TRIGGER altered_resends_decided; DROP INDEX intents_wording;
    ALTER TABLE intents DROP COLUMN wording; ALTER TABLE intents DROP COLUMN written;
    ALTER TABLE intents DROP COLUMN filled_in;
    DROP INDEX audit_log_sending_check; DROP INDEX audit_log_target; DROP INDEX audit_log_control;
    DROP TABLE request_keys; DROP INDEX intents_edited_from; DROP TABLE assistant_bookmarks; DROP TABLE assistant_shown;
    DROP TABLE assistant_change_key; DROP TABLE outages; DROP TABLE gate_awake; ALTER TABLE intents DROP COLUMN event_start;
    DROP TABLE mail_sort_items; DROP TABLE mail_sort_runs; DROP TABLE mail_sort_lists;
    ALTER TABLE intents DROP COLUMN party; DROP TABLE outside_models;
    ALTER TABLE inference_remote_calls DROP COLUMN party;
    ALTER TABLE inference_remote_calls DROP COLUMN rules;
    ALTER TABLE inference_remote_calls DROP COLUMN items;
    ALTER TABLE inference_remote_calls DROP COLUMN hidden;
    DROP INDEX inference_remote_calls_started;
    ALTER TABLE inference_remote_calls DROP COLUMN started_seq;
    DROP TABLE inference_ended_dismissed; PRAGMA user_version = 32;`)
  db.close()
}

describe("invariant: an update never changes what the owner's record vouches for", () => {
  it("verifies a record written before the access rules existed", () => {
    beforeTheUpdate()
    const old = new DatabaseSync(gate.dbPath)
    const record: unknown = JSON.parse(gate.store.value ?? "")
    expect(record).toMatchObject({ snapshotHash: oldSnapshotHash(old) })
    expect(JSON.stringify(record)).not.toContain("narrow")
    old.close()
    const before = gate.store.value
    gate.start()
    expect(gate.denied()).toBeUndefined()
    // Reading it writes nothing: neither the record nor the log moves.
    expect(gate.store.value).toBe(before)
    expect(fileRoots.approved(gate.db)?.roots).toHaveLength(1)
  })

  it("derives the first rules from the settings signed before, and stores none", () => {
    beforeTheUpdate()
    gate.start()
    const state = accessState(gate.db)
    expect(state).toMatchObject({ verified: true, chosen: false })
    const level = (area: "todos" | "calendar" | "email", party = "claude") => {
      const { see, act } = decide(state.layers, { area, groups: [] }, party)
      return { see, act }
    }
    expect(level("todos")).toEqual({ see: 100, act: 1 })
    expect(level("calendar")).toEqual({ see: 11, act: 1 })
    expect(level("email")).toEqual({ see: 0, act: 0 })
    expect(level("email", "eido").act).toBe(1)
    expect(level("todos", "eido").act).toBe(2)
    expect(
      gate.db.prepare("SELECT COUNT(*) AS n FROM approved_access_rules").get()
    ).toEqual({ n: 0 })
  })

  it("gives nothing where an earlier setting was taken out of the file", () => {
    beforeTheUpdate()
    const db = new DatabaseSync(gate.dbPath)
    db.exec("DELETE FROM approved_assistant_access")
    db.close()
    gate.start()
    expect(accessState(gate.db).verified).toBe(false)
    expect(
      decide(accessLayers(gate.db), { area: "todos", groups: [] }, "claude").see
    ).toBe(0)
  })
})

describe("a database from a newer eido", () => {
  it("is refused before anything is written to it", () => {
    gate.stop()
    const newer = new DatabaseSync(gate.dbPath)
    const own = Number(
      newer.prepare("PRAGMA user_version").get()?.["user_version"]
    )
    newer.exec("PRAGMA user_version = 99")
    newer.close()
    const before = readFileSync(gate.dbPath)
    expect(() => openControlDb(gate.dbPath)).toThrow(ControlDbTooNew)
    expect(readFileSync(gate.dbPath).equals(before)).toBe(true)
    const after = new DatabaseSync(gate.dbPath)
    expect(after.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 99,
    })
    after.exec(`PRAGMA user_version = ${String(own)}`)
    after.close()
    gate.start()
  })
})
