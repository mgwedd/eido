import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { verifyChain } from "./audit"
import { openControlDb } from "./control-db"
import {
  decidePending,
  intentHistory,
  intentStatus,
  propose,
  remoteIntentStatus,
  transition,
} from "./intents"
import { openRules } from "./assistant/rules.test-support"
import type { IntentKind } from "./policy"
import { COPY_MARK, settleRestored } from "./restored"
import { auditRows, sample, setup } from "./test-fixtures"
import type { Setup } from "./test-fixtures"

let s: Setup
let dir: string
let copy: DatabaseSync | undefined
beforeEach(() => {
  s = setup()
  dir = mkdtempSync(join(tmpdir(), "eido-restored-"))
})
afterEach(() => {
  copy?.close()
  copy = undefined
  s.cleanup()
  rmSync(dir, { recursive: true, force: true })
})

/** The database as the backup would hold it now, put back and opened. */
function restore(mark = true): DatabaseSync {
  const path = join(dir, "eido-control.db")
  s.db.prepare("VACUUM INTO ?").run(path)
  copy = openControlDb(path)
  if (mark) copy.exec(`PRAGMA application_id = ${String(COPY_MARK)}`)
  return copy
}

function waiting(kind: IntentKind, party?: string): string {
  const result = propose(s.db, s.policy, {
    intent: sample(kind),
    origin: "reactive",
    ...(party === undefined ? {} : { party }),
  })
  if (!result.ok || result.state !== "pending") throw new Error("not waiting")
  return result.intentId
}

describe("invariant: a restored backup never lets something run twice", () => {
  it("lets go of what waited and what was approved, since both may have run after the backup", () => {
    openRules(s.db, 1)
    const asked = waiting("things.complete_todo", "claude")
    const approved = waiting("email.trash")
    decidePending(s.db, approved, "approved", "approver")
    const db = restore()
    expect(settleRestored(db)).toBe(2)
    expect(intentStatus(db, asked)?.state).toBe("rejected")
    expect(intentStatus(db, approved)?.state).toBe("failed")
    expect(intentHistory(db, asked).at(-1)).toMatchObject({
      actor: "system",
      reason: "restored",
    })
    // Whoever asked is told that, and not that nothing was done.
    expect(remoteIntentStatus(db, asked, "claude")).toEqual({
      state: "rejected",
      reason: "restored",
    })
    expect(verifyChain(db).ok).toBe(true)
  })

  it("keeps what is over, what may be running, and a field the owner answered", () => {
    const done = waiting("email.forward")
    decidePending(s.db, done, "approved", "approver")
    transition(s.db, done, "executed", "executor")
    const running = waiting("email.trash")
    decidePending(s.db, running, "approved", "approver")
    s.db
      .prepare(
        "INSERT INTO execution_attempts (intent_id, direction, started_at) VALUES (?, 'execute', ?)"
      )
      .run(running, new Date().toISOString())
    const answered = waiting("confirm.field")
    decidePending(s.db, answered, "approved", "approver")
    const db = restore()
    expect(settleRestored(db)).toBe(0)
    expect(
      [done, running, answered].map((id) => intentStatus(db, id)?.state)
    ).toEqual(["executed", "approved", "approved"])
  })

  it("ends the sessions of that day", () => {
    s.db
      .prepare(
        "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES ('c1', 'k', 0, '2026-01-01T00:00:00.000Z')"
      )
      .run()
    const columns = s.db
      .prepare("SELECT name, type FROM pragma_table_info('sessions')")
      .all()
    s.db
      .prepare(
        `INSERT INTO sessions (${columns.map(({ name }) => String(name)).join(", ")})
         VALUES (${columns.map(() => "?").join(", ")})`
      )
      .run(
        ...columns.map(({ name, type }) =>
          name === "credential_id"
            ? "c1"
            : type === "INTEGER"
              ? 0
              : "2099-01-01T00:00:00.000Z"
        )
      )
    const db = restore()
    settleRestored(db)
    expect(db.prepare("SELECT * FROM sessions").all()).toEqual([])
  })

  it("does it once, and never to a database that is no backup", () => {
    const id = waiting("email.forward")
    expect(settleRestored(s.db)).toBeUndefined()
    expect(intentStatus(s.db, id)?.state).toBe("pending")
    const db = restore()
    expect(settleRestored(db)).toBe(1)
    const rows = auditRows(db).length
    expect(settleRestored(db)).toBeUndefined()
    expect(auditRows(db)).toHaveLength(rows)
    expect(
      auditRows(db).filter(({ action }) => action === "control.restored")
    ).toHaveLength(1)
  })
})
