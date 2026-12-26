import { mkdtempSync, rmSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { COPY_MARK, openControlDb } from "../control-db"
import { settleRestored } from "../restored"
import { passkeyApprover } from "../test-fixtures"
import { lost, snapshot } from "./fake-mailbox.test-support"
import type { Step } from "./fake-mailbox.test-support"
import {
  approved,
  settled,
  statusOf,
  twoGroups,
  world,
} from "./sort-world.test-support"
import type { World } from "./sort-world.test-support"
import type { MailSorts } from "./run"

// A backup made while an inbox was being cleared, put back later. What the owner did in between is
// not in it, so nothing of it may go on by itself.

let w: World
let folder: string
let restored: DatabaseSync | undefined

beforeEach(() => {
  w = world(20, 5)
  folder = mkdtempSync(join(tmpdir(), "eido-restore-"))
})
afterEach(() => {
  restored?.close()
  restored = undefined
  w.s.cleanup()
  rmSync(folder, { recursive: true, force: true })
})

/** The connection is lost at the second call of this step, and nobody tries again. */
async function halfway(step: Step, start: (gate: MailSorts) => void) {
  let calls = 0
  w.box.at = (at) => {
    if (at === step && ++calls === 2) lost()
  }
  const gate = w.gate({
    wait: (_ms, signal) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve())
      }),
  })
  start(gate)
  await settled()
  await gate.close()
  w.box.at = () => undefined
}

const backup = (): string => {
  const path = join(folder, "eido-control.db")
  w.db.prepare("VACUUM INTO ?").run(path)
  return path
}

/** Starts the gate on the backup, as main.ts does. */
async function restore(path: string): Promise<MailSorts> {
  restored = openControlDb(path)
  restored.exec(`PRAGMA application_id = ${String(COPY_MARK)}`)
  settleRestored(restored)
  const gate = w.gate({ db: restored })
  gate.resume()
  await settled()
  return gate
}

describe("a backup made while a clearing was under way", () => {
  it("does not clear again what the owner has undone since", async () => {
    const before = snapshot(w.box)
    const id = approved(w, twoGroups(20))
    await halfway("apply", (gate) => void gate.execute(id))
    const path = backup()
    const gate = w.gate()
    await gate.execute(id)
    const undo = gate.undo(id)
    if (!undo.ok) throw new Error(undo.code)
    await undo.done
    expect(snapshot(w.box)).toBe(before)

    const after = await restore(path)
    expect(snapshot(w.box)).toBe(before)
    expect(statusOf(after, id)).toMatchObject({
      state: "done",
      endedBy: "restored",
      skipped: [{ reason: "stopped", count: 15 }],
    })
    // Asked to run once more, it still does not.
    await after.execute(id)
    expect(snapshot(w.box)).toBe(before)
  })

  it("does not finish the piece it was in either, since the owner may have stopped it", async () => {
    const id = approved(w, twoGroups(20))
    await halfway("changed", (gate) => void gate.execute(id))
    const path = backup()
    const stood = snapshot(w.box)
    await restore(path)
    expect(snapshot(w.box)).toBe(stood)
  })

  it("does not go on putting back, and Undo can be pressed again", async () => {
    const before = snapshot(w.box)
    const id = approved(w, twoGroups(20))
    await w.gate().execute(id)
    await halfway("undo", (gate) => {
      gate.undo(id)
    })
    const path = backup()
    const stood = snapshot(w.box)
    expect(stood).not.toBe(before)

    const after = await restore(path)
    expect(snapshot(w.box)).toBe(stood)
    const again = after.undo(id)
    if (!again.ok) throw new Error(again.code)
    await again.done
    expect(snapshot(w.box)).toBe(before)
  })

  it("leaves one that begins after the restore alone", async () => {
    const path = backup()
    await restore(path)
    if (restored === undefined) throw new Error("no database")
    const now: World = {
      ...w,
      db: restored,
      approve: passkeyApprover(restored),
    }
    const id = approved(now, twoGroups(20))
    expect(await w.gate({ db: restored }).execute(id)).toMatchObject({
      result: { done: 20 },
    })
  })
})
