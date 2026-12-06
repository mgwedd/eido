import { EventEmitter } from "node:events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ConnectorManifest } from "@eido/schemas"
import { verifyChain } from "../audit"
import { createExecutor } from "../executor"
import { intentStatus, propose } from "../intents"
import {
  THINGS_OPS,
  auditRows,
  manifest,
  sample,
  setup,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { runThingsScript } from "./runner"
import { THINGS_WRITERS, createThingsTransport } from "./things-writers"

const mocked = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock("node:child_process", () => ({ spawn: mocked.spawn }))

class Pipe extends EventEmitter {
  resume = vi.fn()
}
class Child extends EventEmitter {
  stdout = new Pipe()
  stderr = new Pipe()
  kill = vi.fn()
}

let child: Child
let s: Setup | undefined
beforeEach(() => {
  child = new Child()
  mocked.spawn.mockReset().mockReturnValue(child)
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  s?.cleanup()
  s = undefined
})

/** The things connector as the real manifest pins it: macOS Automation, no egress. */
function thingsManifest(): ConnectorManifest {
  return {
    ...manifest("things", THINGS_OPS),
    auth: { type: "macos-automation", scopes: ["write"] },
    egress: { hosts: [] },
  }
}

/** An approved to-do write, run through the real executor, writer, transport and direct runner. */
function approvedWrite() {
  s = setup([thingsManifest()])
  const proposed = propose(s.db, s.policy, {
    intent: sample("things.complete_todo"),
    origin: "reactive",
  })
  if (!proposed.ok) throw new Error(proposed.code)
  s.db
    .prepare("UPDATE intents SET tier='approval' WHERE id=?")
    .run(proposed.intentId)
  s.db.exec(
    "INSERT INTO credentials(credential_id,public_key,sign_count,created_at) VALUES ('credential','synthetic-public-key',0,'now')"
  )
  s.db
    .prepare(
      "INSERT INTO approval_nonces(nonce,intent_id,issued_at,used_at) VALUES ('nonce',?,'then','now')"
    )
    .run(proposed.intentId)
  s.db
    .prepare(
      "INSERT INTO approvals(intent_id,bundle_hash,decision,signature,credential_id,sign_count,nonce,decided_at) SELECT id,payload_hash,'approved','synthetic-signature','credential',0,'nonce','now' FROM intents WHERE id=?"
    )
    .run(proposed.intentId)
  s.db
    .prepare("UPDATE intents SET state='approved' WHERE id=?")
    .run(proposed.intentId)
  return {
    id: proposed.intentId,
    db: s.db,
    executor: createExecutor(
      s.db,
      THINGS_WRITERS,
      createThingsTransport(runThingsScript)
    ),
  }
}

describe("a direct Things write through the executor (#926)", () => {
  it("is outcome unknown when osascript hits its limit, and its claim is kept", async () => {
    const f = approvedWrite()
    const first = f.executor.execute(f.id)
    await vi.advanceTimersByTimeAsync(11_000)
    expect(await first).toEqual({ ok: false, code: "outcome_unknown" })
    expect(child.kill).toHaveBeenCalledWith("SIGKILL")
    const actions = auditRows(f.db)
      .filter((row) => row.target === f.id)
      .map((row) => row.action)
    expect(actions).toContain("execute.outcome_unknown")
    expect(actions.some((a) => a.startsWith("execute.failed"))).toBe(false)
    expect(intentStatus(f.db, f.id)?.state).toBe("approved")
    // The claim stays: the script that may have run is never started again.
    expect(await f.executor.execute(f.id)).toEqual({
      ok: false,
      code: "outcome_unresolved",
    })
    expect(mocked.spawn).toHaveBeenCalledTimes(1)
    expect(verifyChain(f.db).ok).toBe(true)
  })

  it("stays a clean failure when osascript exits with an error status", async () => {
    const f = approvedWrite()
    const first = f.executor.execute(f.id)
    await vi.advanceTimersByTimeAsync(0)
    child.stderr.emit("data", Buffer.from("synthetic failure"))
    child.emit("close", 1)
    expect(await first).toEqual({ ok: false, code: "upstream_error" })
    const actions = auditRows(f.db)
      .filter((row) => row.target === f.id)
      .map((row) => row.action)
    expect(actions).toContain("execute.failed.upstream_error")
    expect(actions).not.toContain("execute.outcome_unknown")
    expect(intentStatus(f.db, f.id)?.state).toBe("failed")
  })
})
