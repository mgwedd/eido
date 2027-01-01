import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest"
import { verifyChain } from "./audit"
import { COPY_MARK, openControlDb } from "./control-db"
import {
  decidePending,
  intentHistory,
  intentStatus,
  letGo,
  propose,
  remoteIntentStatus,
  renewIntent,
  renewable,
  transition,
} from "./intents"
import { openRules } from "./assistant/rules.test-support"
import { lapsedIntents } from "./phone/lapsed"
import type { IntentKind } from "./policy"
import { settleRestored } from "./restored"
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

  it("says so too of what is long over by the time it is put back", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    onTestFinished(() => void vi.useRealTimers())
    openRules(s.db, 1)
    const asked = waiting("email.send", "claude")
    const approved = waiting("things.complete_todo", "claude")
    decidePending(s.db, approved, "approved", "approver")
    const db = restore()
    vi.setSystemTime(Date.now() + 60 * 86_400_000)
    expect(settleRestored(db)).toBe(2)
    for (const id of [asked, approved])
      expect(remoteIntentStatus(db, id, "claude")).toMatchObject({
        reason: "restored",
      })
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

  it("drops the log of the database it replaced, which would let what ran wait again", () => {
    const id = waiting("email.trash")
    const path = join(dir, "eido-control.db")
    s.db.prepare("VACUUM INTO ?").run(path)
    const marked = new DatabaseSync(path)
    marked.exec(`PRAGMA application_id = ${String(COPY_MARK)}`)
    marked.close()
    // The same file lived on after the backup, and stopped with its last changes in the log.
    const lived = join(dir, "lived.db")
    copyFileSync(path, lived)
    const later = new DatabaseSync(lived)
    later.exec("PRAGMA journal_mode = WAL")
    later.exec("PRAGMA wal_autocheckpoint = 0")
    later.exec("PRAGMA application_id = 0")
    decidePending(later, id, "approved", "approver")
    copyFileSync(`${lived}-wal`, `${path}-wal`)
    copyFileSync(`${lived}-shm`, `${path}-shm`)
    later.close()

    copy = openControlDb(path)
    expect(intentStatus(copy, id)?.state).toBe("pending")
    expect(settleRestored(copy)).toBe(1)
    expect(intentStatus(copy, id)?.state).toBe("rejected")
    // The mark left the file, so what is written from now on is kept.
    copy.close()
    copy = openControlDb(path)
    expect(settleRestored(copy)).toBeUndefined()
    expect(intentStatus(copy, id)?.state).toBe("rejected")
  })

  it("offers nothing again that had lapsed before the backup, but what lapses after it", () => {
    const before = waiting("email.trash")
    letGo(s.db, before, "lapsed_waited")
    const db = restore()
    expect(settleRestored(db)).toBe(0)
    const now = Date.now()
    const refused = { ok: false, code: "restored" }
    expect(renewable(db, before, now)).toEqual(refused)
    expect(renewIntent(db, s.policy, before, now)).toEqual(refused)
    expect(lapsedIntents(db, now)).toMatchObject([{ id: before, again: false }])
    const after = propose(db, s.policy, {
      intent: sample("email.forward"),
      origin: "reactive",
    })
    if (!after.ok) throw new Error(after.code)
    letGo(db, after.intentId, "lapsed_waited")
    expect(renewable(db, after.intentId, now).ok).toBe(true)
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
