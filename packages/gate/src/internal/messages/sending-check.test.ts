import { createHash } from "node:crypto"
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { GateMessagesSetup } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { verifyChain } from "../audit"
import { openControlDb } from "../control-db"
import { auditRows } from "../test-fixtures"
import {
  CHECK_GAP_MS,
  MESSAGES_CHECK_SCRIPT_PATH,
  MESSAGES_CHECK_SCRIPT_SHA256,
  createSendingCheck,
  sendingState,
} from "./sending-check"

// Every run here is a real child process standing in for `osascript`; nothing runs AppleScript.

let dir: string
let db: DatabaseSync
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-check-"))
  db = openControlDb(":memory:")
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

function fake(body: string): string {
  const path = join(dir, "osascript")
  writeFileSync(
    path,
    `#!/bin/sh\necho run >> '${dir}/runs'\ncat > '${dir}/script'\nprintf '%s\\0' "$@" > '${dir}/argv'\n${body}\n`
  )
  chmodSync(path, 0o700)
  return path
}
const runs = () => {
  try {
    return readFileSync(join(dir, "runs"), "utf8").trim().split("\n").length
  } catch {
    return 0
  }
}

const spawned = test.skipIf(process.platform === "win32")

describe("the pinned check script", () => {
  const source = readFileSync(MESSAGES_CHECK_SCRIPT_PATH, "utf8")

  test("is the pinned bytes, and sends nothing", () => {
    expect(createHash("sha256").update(source).digest("hex")).toBe(
      MESSAGES_CHECK_SCRIPT_SHA256
    )
    expect(source).not.toMatch(/\b(send|participant|chat|make|delete|login)\b/i)
  })

  test("a changed script is never run", async () => {
    const scriptPath = join(dir, "changed.applescript")
    writeFileSync(scriptPath, `${source}-- changed\n`)
    await createSendingCheck(db, { command: fake("echo '1 1'"), scriptPath })()
    expect(runs()).toBe(0)
    expect(sendingState(db).sending).toBe("failed")
  })
})

describe("the outcome of a check", () => {
  type Row = [
    string,
    string,
    GateMessagesSetup["sending"],
    GateMessagesSetup["sendsOver"],
  ]
  spawned.each<Row>([
    ["both accounts", "echo '1 1'", "ready", ["iMessage", "SMS"]],
    ["iMessage only", "echo '2 0'", "ready", ["iMessage"]],
    ["SMS only", "echo '0 1'", "ready", ["SMS"]],
    ["no enabled account", "echo '0 0'", "no_account", []],
    ["an answer that is not two counts", "echo sent", "failed", []],
    ["a refused permission", "echo '(-1743)' >&2\nexit 1", "not_allowed", []],
    ["another error", "echo '(-1728)' >&2\nexit 1", "failed", []],
  ])(
    "%s",
    async (_name, body, sending, sendsOver) => {
      await createSendingCheck(db, { command: fake(body) })()
      expect(sendingState(db)).toEqual({ sending, sendsOver })
      // The script gets no value from anyone, and its bytes on standard input.
      expect(readFileSync(join(dir, "argv"), "utf8")).toBe("-\0")
      expect(readFileSync(join(dir, "script"))).toEqual(
        readFileSync(MESSAGES_CHECK_SCRIPT_PATH)
      )
      expect(auditRows(db).map((row) => [row.actor, row.target])).toEqual([
        ["owner", "messages"],
      ])
      expect(verifyChain(db).ok).toBe(true)
    },
    30_000
  )

  spawned(
    "a prompt nobody answers ends as failed",
    async () => {
      await createSendingCheck(db, {
        command: fake("exec sleep 20"),
        timeoutMs: 200,
      })()
      expect(sendingState(db).sending).toBe("failed")
    },
    30_000
  )

  test("is not_checked before any check", () => {
    expect(sendingState(db)).toEqual({ sending: "not_checked", sendsOver: [] })
  })

  test("is found from its index, without a scan of the log", () => {
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT seq, action FROM audit_log WHERE action GLOB 'messages.sending_check.*' ORDER BY seq DESC LIMIT 1"
      )
      .all()
      .map((row) => String(row["detail"]))
    expect(plan.join("\n")).toContain("audit_log_sending_check")
  })
})

describe("repeated presses", () => {
  spawned(
    "join the running check, and one right after it does not run again",
    async () => {
      let at = 0
      const check = createSendingCheck(
        db,
        { command: fake("sleep 0.2\necho '1 0'") },
        () => at
      )
      await Promise.all([check(), check(), check()])
      expect(runs()).toBe(1)
      at = CHECK_GAP_MS - 1
      await check()
      expect(runs()).toBe(1)
      at = CHECK_GAP_MS
      await check()
      expect(runs()).toBe(2)
      expect(auditRows(db)).toHaveLength(2)
    },
    30_000
  )
})
