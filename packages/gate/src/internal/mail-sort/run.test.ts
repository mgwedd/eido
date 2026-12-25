import { validateGateMailSortStatus } from "@eido/schemas"
import type { GateMailSortStatus } from "@eido/schemas"
import { afterEach, describe, expect, it, vi } from "vitest"
import { verifyChain } from "../audit"
import * as checkpoint from "../control-checkpoint"
import { decidePending } from "../intents"
import {
  auditRows,
  loggedText,
  manifest,
  MAIL_OPS,
  signedPin,
} from "../test-fixtures"
import { fakeMailbox, lost, never, snapshot } from "./fake-mailbox.test-support"
import type { Step } from "./fake-mailbox.test-support"
import {
  LABEL_ONLY,
  NEWS,
  RECEIPTS,
  approved,
  ids,
  intentState,
  messages,
  onlyLook,
  proposed,
  settled,
  statusOf,
  twoGroups,
  world,
} from "./sort-world.test-support"
import type { World } from "./sort-world.test-support"
import { MailSortRefused, MailSortUnreachable } from "./types"

const worlds: World[] = []
const open = (size: number, chunk?: number): World => {
  const w = world(size, chunk)
  worlds.push(w)
  return w
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const w of worlds.splice(0)) w.s.cleanup()
})

const actions = (w: World, id: string) =>
  auditRows(w.db)
    .filter((row) => row.target === id && !row.action.startsWith("intent."))
    .map((row) => row.action)

/** What the mailbox looks like after an undisturbed run over the same messages. */
async function undisturbed(size: number, chunk: number): Promise<string> {
  const w = open(size, chunk)
  await w.gate().execute(approved(w, twoGroups(size, 5)))
  return snapshot(w.box)
}

describe("running a batch", () => {
  it("clears exactly the listed messages of a large inbox, each once", async () => {
    const w = open(2_000)
    const sorts = w.gate()
    const id = approved(w, twoGroups(2_000, 100))
    const result = await sorts.execute(id)

    expect(result).toEqual({
      ok: true,
      upstreamRef: null,
      result: { done: 1_900, skipped: {} },
    })
    expect(intentState(w, id)).toBe("executed")
    const places = [...w.box.messages.values()].map((m) => m.place)
    expect(places.filter((p) => p === "archive")).toHaveLength(950)
    expect(places.filter((p) => p === "News")).toHaveLength(950)
    expect(places.slice(-100).every((p) => p === "inbox")).toBe(true)
    expect(w.box.changes.size).toBe(1_900)
    expect([...w.box.changes.values()].every((n) => n === 1)).toBe(true)
    expect(Math.max(...w.box.calls.apply.map((c) => c.length))).toBe(150)

    const status = statusOf(sorts, id)
    expect(validateGateMailSortStatus(status).ok).toBe(true)
    expect(status).toMatchObject({
      state: "done",
      total: 1_900,
      done: 1_900,
      undone: 0,
      skipped: [],
      undoUntil: "2026-12-31T09:00:00.000Z",
    })
    expect(status.groups.map((g) => [g.name, g.done, g.senderCount])).toEqual([
      ["Receipts", 950, 7],
      ["News", 950, 7],
    ])
    expect(status.groups[0]?.senders[0]).toEqual({
      address: "sender0@example.com",
      count: 136,
    })
    expect(actions(w, id)).toEqual(["execute.started", "execute"])
    expect(verifyChain(w.db).ok).toBe(true)
  })

  it.each([2, 6])(
    "asks the database as often per chunk, however large the batch: %i chunks",
    async (chunks) => {
      const w = open(chunks * 150)
      const sorts = w.gate()
      const id = approved(w, [
        { name: "A", ids: ids(0, chunks * 150), change: RECEIPTS },
      ])
      let prepared = 0
      const prepare = w.db.prepare.bind(w.db)
      w.db.prepare = (sql: string) => {
        prepared++
        return prepare(sql)
      }
      await sorts.execute(id)
      const run = prepared
      const undone = sorts.undo(id)
      if (undone.ok) await undone.done
      expect(statusOf(sorts, id).undone).toBe(chunks * 150)
      // Far below one for each of a chunk's messages.
      expect(run / chunks).toBeLessThanOrEqual(90)
      expect((prepared - run) / chunks).toBeLessThanOrEqual(75)
    }
  )

  it("leaves alone what changed after the owner signed, and says why", async () => {
    const w = open(40, 10)
    const id = approved(w, twoGroups(40))
    const message = (n: number) => {
      const found = w.box.messages.get(`m${String(n)}`)
      if (found === undefined) throw new Error("no such message")
      return found
    }
    w.box.messages.delete("m1")
    message(2).place = "archive"
    message(3).starred = true
    message(25).from = "someone.else@example.com"
    // New mail that came in since is on no list.
    w.box.messages.set("m99", { ...message(4), labels: new Set() })
    const sorts = w.gate()
    await sorts.execute(id)
    const status = statusOf(sorts, id)
    expect(status.done).toBe(36)
    expect(status.skipped).toEqual([
      { reason: "gone", count: 1 },
      { reason: "moved", count: 1 },
      { reason: "sender_changed", count: 1 },
      { reason: "starred", count: 1 },
    ])
    expect(message(3).place).toBe("inbox")
    expect(message(25).place).toBe("inbox")
    expect(message(99).place).toBe("inbox")
  })

  it("keeps a star the owner saw on the list from being a reason", async () => {
    const w = open(3)
    const first = w.box.messages.get("m0")
    if (first === undefined) throw new Error("no message")
    first.starred = true
    const sorts = w.gate()
    const id = approved(w, [{ name: "A", ids: ids(0, 3), change: RECEIPTS }])
    await sorts.execute(id)
    expect(statusOf(sorts, id).done).toBe(3)
  })

  it("starts one run for two calls, and does not run a finished batch again", async () => {
    const w = open(30, 10)
    const sorts = w.gate()
    const id = approved(w, twoGroups(30))
    const [one, two] = await Promise.all([sorts.execute(id), sorts.execute(id)])
    expect(two).toEqual(one)
    expect(actions(w, id).filter((a) => a === "execute.started")).toHaveLength(
      1
    )
    const calls = w.box.calls.apply.length
    expect(await sorts.execute(id)).toEqual(one)
    expect(w.box.calls.apply).toHaveLength(calls)
    expect(actions(w, id).at(-1)).toBe("execute.replayed")
    // The recorded result is bound to its audit row, so another one is not passed on.
    w.db.exec(`UPDATE executions SET result = '{"done":31}'`)
    expect(await sorts.execute(id)).toEqual({
      ok: false,
      code: "record_mismatch",
    })
  })

  it("holds no transaction while the mailbox works", async () => {
    const w = open(20, 10)
    let seen = 0
    w.box.at = () => {
      seen++
      expect(w.db.isTransaction).toBe(false)
    }
    await w.gate().execute(approved(w, twoGroups(20)))
    expect(seen).toBeGreaterThan(20)
  })

  it("puts no address, message id or group name in the log", async () => {
    const w = open(20, 10)
    const sorts = w.gate()
    const id = approved(w, twoGroups(20))
    await sorts.execute(id)
    const undone = sorts.undo(id)
    if (undone.ok) await undone.done
    expect(loggedText(w.db)).not.toMatch(/sender\d|"m\d+"|Receipts|News/)
  })
})

describe("what must hold before a batch starts", () => {
  it("is a signature by a passkey that still counts", async () => {
    const w = open(10)
    const sorts = w.gate()
    const waiting = proposed(w, twoGroups(10))
    expect(await sorts.execute(waiting)).toEqual({
      ok: false,
      code: "invalid_state",
    })
    // Approved in the row alone, as a process that can write the database could do.
    w.db.prepare("UPDATE intents SET state='approved' WHERE id=?").run(waiting)
    expect(await sorts.execute(waiting)).toEqual({
      ok: false,
      code: "missing_approval",
    })
    // Nothing began, so nothing is recorded as begun.
    expect(actions(w, waiting)).toEqual([
      "execute.refused.invalid_state",
      "execute.refused.missing_approval",
    ])
    expect(sorts.stop(waiting)).toBe(false)
    // Lowering the tier does not help either.
    w.db
      .prepare("UPDATE intents SET state='proposed', tier='auto' WHERE id=?")
      .run(waiting)
    expect(await sorts.execute(waiting)).toMatchObject({ ok: false })
    expect(w.box.calls.apply).toEqual([])
  })

  it.each([
    [
      "its list was changed",
      (w: World) =>
        w.db.exec(
          `UPDATE mail_sort_lists SET list_json = replace(list_json, '"m3"', '"m9"')`
        ),
    ],
    [
      "its list is gone",
      (w: World) => w.db.exec("DELETE FROM mail_sort_lists"),
    ],
    [
      "its payload was changed",
      (w: World) =>
        w.db.exec(
          "UPDATE intents SET payload_json = replace(payload_json, 'archive', 'stay')"
        ),
    ],
  ])("refuses and alerts when %s", async (_name, change) => {
    const w = open(10)
    const sorts = w.gate()
    const id = approved(w, [{ name: "A", ids: ids(0, 8), change: RECEIPTS }])
    change(w)
    expect(await sorts.execute(id)).toEqual({
      ok: false,
      code: "hash_mismatch",
    })
    expect(intentState(w, id)).toBe("failed")
    expect(actions(w, id)).toEqual(["alert.hash_mismatch"])
    expect(w.box.calls.apply).toEqual([])
  })

  it("is a connector that is on, healthy and has a sorter", async () => {
    const w = open(10)
    const id = approved(w, twoGroups(10))
    const sorts = w.gate()
    w.db.exec("UPDATE connectors SET health='open' WHERE name='mail'")
    expect(await sorts.execute(id)).toMatchObject({
      code: "connector_unavailable",
    })
    w.db.exec(
      "UPDATE connectors SET health='healthy', enabled=0 WHERE name='mail'"
    )
    expect(await sorts.execute(id)).toMatchObject({
      code: "connector_unavailable",
    })
    w.db.exec("UPDATE connectors SET enabled=1 WHERE name='mail'")
    expect(await w.gate({ sorters: [] }).execute(id)).toMatchObject({
      code: "unknown_writer",
    })
    // Refused is not failed: the approval stands and the same batch runs now.
    expect(await sorts.execute(id)).toMatchObject({ ok: true })
  })
})

describe("what must hold before a batch starts, by the owner's rules", () => {
  it.each([
    ["email", "area:email"],
    ["mail of someone on its list", "group:sender3"],
  ])("fails when eido may only look at %s by now", async (_name, thing) => {
    const w = open(10)
    const before = snapshot(w.box)
    const sorts = w.gate()
    const id = approved(w, twoGroups(10))
    onlyLook(w, thing)
    expect(await sorts.execute(id)).toEqual({ ok: false, code: "closed" })
    expect(intentState(w, id)).toBe("failed")
    expect(statusOf(sorts, id)).toMatchObject({
      state: "failed",
      endedBy: "rules",
    })
    expect(actions(w, id)).toEqual(["execute.failed.closed"])
    expect(snapshot(w.box)).toBe(before)
  })

  it("runs when the rules are about someone who is not on its list", async () => {
    const w = open(10)
    const id = approved(w, [{ name: "A", ids: ids(0, 3), change: RECEIPTS }])
    onlyLook(w, "group:sender3")
    expect(await w.gate().execute(id)).toMatchObject({ result: { done: 3 } })
  })
})

describe("a gate that stops in the middle", () => {
  // Every step of a run over 25 messages in chunks of 5, one after another.
  const steps = async (): Promise<number> => {
    const w = open(25, 5)
    let count = 0
    w.box.at = () => {
      count++
    }
    await w.gate().execute(approved(w, twoGroups(25, 5)))
    return count
  }

  it("ends in the same mailbox wherever it stopped, and undoes all of it", async () => {
    const wanted = await undisturbed(25, 5)
    const count = await steps()
    // Two groups of two chunks: a label, then for each chunk its start, journal, messages and end.
    expect(count).toBe(2 + 4 * 3 + 20)
    for (let stop = 1; stop <= count; stop++) {
      const w = open(25, 5)
      const before = snapshot(w.box)
      const id = approved(w, twoGroups(25, 5))
      let step = 0
      // The process dies here: its call never comes back.
      w.box.at = () => (++step === stop ? never() : undefined)
      void w.gate().execute(id)
      await settled()
      expect(intentState(w, id), `step ${String(stop)}`).toBe("approved")

      w.box.at = () => undefined
      const next = w.gate()
      next.resume()
      const result = await next.execute(id)
      expect(result, `step ${String(stop)}`).toMatchObject({
        ok: true,
        result: { done: 20, skipped: {} },
      })
      expect(snapshot(w.box), `step ${String(stop)}`).toBe(wanted)
      const undone = next.undo(id)
      if (!undone.ok) throw new Error(undone.code)
      await undone.done
      expect(snapshot(w.box), `undo after step ${String(stop)}`).toBe(before)
      await next.close()
      worlds.splice(worlds.indexOf(w), 1)
      w.s.cleanup()
    }
  }, 120_000)

  it("survives two restarts, and the process that was replaced writes nothing more", async () => {
    const wanted = await undisturbed(45, 10)
    const w = open(45, 10)
    const id = approved(w, twoGroups(45, 5))
    let resume: (() => void) | undefined
    let step = 0
    w.box.at = () =>
      ++step === 9 ? new Promise<void>((go) => (resume = go)) : undefined
    const first = w.gate()
    const replaced = first.execute(id)
    await settled()
    step = 100
    let second = 0
    w.box.at = () => (++second === 14 ? never() : undefined)
    void w.gate().execute(id)
    await settled()
    w.box.at = () => undefined
    const third = w.gate()
    third.resume()
    expect(await third.execute(id)).toMatchObject({ result: { done: 40 } })
    // The first process was only stuck, not dead: it wakes up and finds that the run is not its own.
    const rows = auditRows(w.db).length
    resume?.()
    expect(await replaced).toEqual({ ok: false, code: "outcome_unresolved" })
    expect(auditRows(w.db)).toHaveLength(rows)
    expect(snapshot(w.box)).toBe(wanted)
    await third.close()
  })

  it("goes on in one process only when two of them have the run", async () => {
    const wanted = await undisturbed(45, 10)
    const w = open(45, 10)
    const id = approved(w, twoGroups(45, 5))
    const wake: (() => void)[] = []
    let holdAt = 5
    let step = 0
    w.box.at = () =>
      ++step === holdAt ? new Promise<void>((go) => wake.push(go)) : undefined
    const first = w.gate().execute(id)
    await settled()
    // The second one takes the run over while the first still waits for its mailbox.
    step = 0
    holdAt = 7
    const second = w.gate().execute(id)
    await settled()
    expect(wake).toHaveLength(2)
    const calls = w.box.calls.apply.length
    wake[0]?.()
    expect(await first).toEqual({ ok: false, code: "outcome_unresolved" })
    expect(w.box.calls.apply).toHaveLength(calls)
    expect(intentState(w, id)).toBe("approved")
    wake[1]?.()
    expect(await second).toMatchObject({ result: { done: 40, skipped: {} } })
    expect(snapshot(w.box)).toBe(wanted)
  })

  it("starts what was approved and never tried, but not what was refused", async () => {
    const w = open(20, 10)
    const never_ = approved(w, [
      { name: "A", ids: ids(0, 5), change: RECEIPTS },
    ])
    const refused = approved(w, [
      { name: "B", ids: ids(5, 10), change: RECEIPTS },
    ])
    const waiting = proposed(w, [
      { name: "C", ids: ids(10, 15), change: RECEIPTS },
    ])
    await w.gate({ sorters: [] }).execute(refused)
    const sorts = w.gate()
    const ran: string[] = []
    sorts.resume((id) => {
      ran.push(id)
      return sorts.execute(id)
    })
    await settled()
    expect(ran).toEqual([never_])
    expect(intentState(w, never_)).toBe("executed")
    expect(intentState(w, refused)).toBe("approved")
    expect(intentState(w, waiting)).toBe("pending")
    await sorts.close()
  })

  it("stops at once when asked to, and goes on at the next start", async () => {
    const w = open(45, 10)
    const id = approved(w, twoGroups(45, 5))
    let step = 0
    w.box.at = () => (++step === 20 ? lost() : undefined)
    // This wait is as long as a real one: only `close` ends it.
    const sorts = w.gate({ wait: undefined })
    const run = sorts.execute(id)
    await settled()
    expect(statusOf(sorts, id).state).toBe("paused")
    await sorts.close()
    expect(await run).toEqual({ ok: false, code: "outcome_unresolved" })
    expect(await sorts.execute(id)).toMatchObject({ ok: false })
    expect(sorts.undo(id)).toMatchObject({ ok: false })
    const next = w.gate()
    next.resume()
    expect(await next.execute(id)).toMatchObject({ result: { done: 40 } })
    await next.close()
  })
})

describe("a gate that starts again", () => {
  it("writes down that it took a clearing over, and an undo, once each", async () => {
    const w = open(45, 10)
    const id = approved(w, twoGroups(45, 5))
    w.box.at = (step) => (step === "changed" ? never() : undefined)
    void w.gate().execute(id)
    await settled()
    expect(actions(w, id)).toEqual(["execute.started"])

    w.box.at = () => undefined
    const next = w.gate()
    next.resume()
    next.resume()
    await next.execute(id)
    expect(actions(w, id)).toEqual([
      "execute.started",
      "mail.sort.resumed",
      "execute",
    ])

    w.box.at = (step) => (step === "undo" ? never() : undefined)
    expect(next.undo(id).ok).toBe(true)
    await settled()
    w.box.at = () => undefined
    const last = w.gate()
    last.resume()
    await settled()
    expect(statusOf(last, id).state).toBe("undone")
    expect(actions(w, id).slice(3)).toEqual([
      "undo.started",
      "mail.sort.resumed",
      "undo",
    ])
    await last.close()
  })
})

describe("a mailbox that does not answer", () => {
  it("is asked again until it does, with longer and longer waits", async () => {
    const wanted = await undisturbed(45, 10)
    const w = open(45, 10)
    let failures = 0
    const states: string[] = []
    const sorts = w.gate()
    const id = approved(w, twoGroups(45, 5))
    w.box.at = (step: Step) => {
      if (step === "changed" && failures < 9) {
        failures++
        lost()
      }
      if (step === "apply") states.push(statusOf(sorts, id).state)
    }
    await sorts.execute(id)
    expect(snapshot(w.box)).toBe(wanted)
    expect(w.waited).toEqual([
      5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000,
    ])
    expect(states.slice(0, 3)).toEqual(["running", "paused", "paused"])
    expect(states.at(-1)).toBe("running")
    expect(statusOf(sorts, id).skipped).toEqual([])
    // A session that failed is closed before the next try.
    expect(w.box.closed).toBeGreaterThanOrEqual(9)
  })

  it("starts with short waits again after an answer, and gives a rate limit its time", async () => {
    const w = open(40, 10)
    let applied = 0
    w.box.at = (step) => {
      if (step !== "apply") return
      applied++
      if (applied === 1 || applied === 3) lost()
      if (applied === 5) throw new MailSortUnreachable("slow down", 90_000)
      if (applied === 7) throw new MailSortUnreachable("slow down", 1e12)
    }
    const id = approved(w, twoGroups(40))
    const sorts = w.gate()
    await sorts.execute(id)
    expect(w.waited).toEqual([5_000, 5_000, 90_000, 3_600_000])
    expect(statusOf(sorts, id).done).toBe(40)
  })

  it("waits when the label cannot be made yet", async () => {
    const w = open(10)
    let tries = 0
    w.box.at = (step) => {
      if (step === "prepare" && ++tries < 3) lost()
    }
    const id = approved(w, twoGroups(10))
    const sorts = w.gate()
    await sorts.execute(id)
    expect(statusOf(sorts, id).done).toBe(10)
    expect(w.box.prepared).toEqual([RECEIPTS, NEWS])
  })

  it("waits out an open breaker and a locked keychain, asking for the read that is due", async () => {
    const w = open(30, 10)
    const id = approved(w, twoGroups(30))
    let rechecks = 0
    const sorts = w.gate({
      recheck: () => {
        rechecks++
        w.db.exec("UPDATE connectors SET health='healthy' WHERE name='mail'")
        return Promise.resolve()
      },
    })
    let applied = 0
    w.box.at = (step) => {
      if (step === "applied" && ++applied === 1)
        w.db.exec("UPDATE connectors SET health='open' WHERE name='mail'")
    }
    await sorts.execute(id)
    expect(rechecks).toBe(1)
    expect(statusOf(sorts, id)).toMatchObject({ done: 30, skipped: [] })
  })

  it("waits while the owner's rules cannot be read, and goes on once they can", async () => {
    const w = open(30, 10)
    const id = approved(w, twoGroups(30))
    let locked = 0
    w.box.at = (step) => {
      if (step === "applied" && locked === 0)
        vi.spyOn(checkpoint, "requireControlState").mockImplementation(() => {
          if (++locked < 3)
            throw new checkpoint.ControlStateError("keychain_locked")
        })
    }
    const sorts = w.gate()
    await sorts.execute(id)
    expect(w.waited).toEqual([5_000, 10_000])
    expect(statusOf(sorts, id)).toMatchObject({ done: 30, skipped: [] })
  })

  it("asks again about messages it got no answer for", async () => {
    const w = open(10)
    const apply = w.box.sorter.apply.bind(w.box.sorter)
    let calls = 0
    w.box.sorter.apply = async (items, change, journal) => {
      const outcomes = await apply(items, change, journal)
      return ++calls === 1 ? outcomes.slice(0, 2) : outcomes
    }
    const id = approved(w, [{ name: "A", ids: ids(0, 6), change: RECEIPTS }])
    const sorts = w.gate()
    await sorts.execute(id)
    expect(w.box.calls.apply).toEqual([ids(0, 6), ids(2, 6)])
    expect(statusOf(sorts, id).done).toBe(6)
    expect([...w.box.changes.values()]).toEqual([1, 1, 1, 1, 1, 1])
  })
})

describe("a mailbox that refuses", () => {
  it("is asked in halves until only what it refuses is left in the inbox", async () => {
    const w = open(64, 32)
    w.box.refuses = new Set(["m5", "m20"])
    const id = approved(w, [{ name: "A", ids: ids(0, 64), change: RECEIPTS }])
    const sorts = w.gate()
    await sorts.execute(id)
    expect(statusOf(sorts, id)).toMatchObject({
      done: 62,
      skipped: [{ reason: "refused", count: 2 }],
    })
    expect(
      [...w.box.messages].filter(([, m]) => m.place === "inbox").map(([i]) => i)
    ).toEqual(["m5", "m20"])
    // Read back whole once, before it is split.
    expect(w.box.calls.apply.slice(0, 2)).toEqual([ids(0, 32), ids(0, 32)])
    expect(w.waited).toEqual([])
  })

  it("does not ask about every message when it refuses all of them", async () => {
    const w = open(400, 20)
    w.box.refuses = new Set(ids(0, 200))
    const id = approved(w, twoGroups(400))
    const sorts = w.gate()
    await sorts.execute(id)
    expect(statusOf(sorts, id)).toMatchObject({
      done: 200,
      skipped: [{ reason: "refused", count: 200 }],
    })
    expect(w.box.calls.apply.length).toBeLessThan(70)
  })

  it.each([
    // m5 and m20 had the label already, so only the read mark went on, where it was missing.
    ["some", ["m4", "m5", "m20"], { labelled: 1, read: 2 }],
    // After a whole chunk of eight the rest is not tried. m5 had the label, and m0 was read too.
    ["all", ids(0, 24), { labelled: 6, read: 1 }],
  ])(
    "lets Undo take off what went through before it would not move %s",
    async (_, stays, partly) => {
      const w = open(24, 8)
      const before = snapshot(w.box)
      w.box.stays = new Set(stays)
      const id = approved(w, [{ name: "A", ids: ids(0, 24), change: RECEIPTS }])
      const sorts = w.gate()
      const done = 24 - stays.length
      const inPart = partly.labelled + partly.read
      expect(await sorts.execute(id)).toEqual({
        ok: true,
        upstreamRef: null,
        result: { done, skipped: { refused: stays.length }, partly: inPart },
      })
      expect(intentState(w, id)).toBe("executed")
      const status = statusOf(sorts, id)
      expect(validateGateMailSortStatus(status).ok).toBe(true)
      expect(status).toMatchObject({
        state: "done",
        done,
        skipped: [{ reason: "refused", count: stays.length }],
        endedBy: null,
        groups: [{ done, partly }],
        undoUntil: "2026-12-31T09:00:00.000Z",
      })
      expect(sorts.undoable(id)).toBe(true)
      const undone = sorts.undo(id)
      if (!undone.ok) throw new Error(undone.code)
      expect(await undone.done).toMatchObject({ ok: true })
      expect(snapshot(w.box)).toBe(before)
      expect(statusOf(sorts, id)).toMatchObject({
        state: "undone",
        undone: done + inPart,
        groups: [{ partly: { labelled: 0, read: 0 } }],
        undoUntil: null,
      })
    }
  )

  it("never calls a message cleared that stayed, when Undo leaves it too", async () => {
    const w = open(10)
    w.box.stays = new Set(ids(0, 10))
    const id = approved(w, [{ name: "A", ids: ids(1, 4), change: RECEIPTS }])
    const sorts = w.gate()
    await sorts.execute(id)
    w.box.messages.delete("m1")
    w.box.refuses = new Set(["m2"])
    const undone = sorts.undo(id)
    if (!undone.ok) throw new Error(undone.code)
    expect(await undone.done).toMatchObject({ result: { undone: 1 } })
    expect(statusOf(sorts, id)).toMatchObject({
      done: 1,
      undone: 1,
      skipped: [
        { reason: "gone", count: 1 },
        { reason: "refused", count: 1 },
      ],
    })
  })

  it("keeps saying what only got its label once the message rows are dropped", async () => {
    const w = open(3)
    w.box.stays = new Set(ids(0, 3))
    const id = approved(w, [{ name: "A", ids: ids(1, 3), change: RECEIPTS }])
    const sorts = w.gate()
    await sorts.execute(id)
    w.now.at = new Date(w.now.at.getTime() + 31 * 24 * 60 * 60 * 1000)
    sorts.resume()
    expect(statusOf(sorts, id)).toMatchObject({
      state: "done",
      groups: [{ done: 0, partly: { labelled: 2, read: 0 } }],
      undoUntil: null,
    })
    await sorts.close()
  })

  it("fails the batch when nothing at all was taken", async () => {
    const w = open(10)
    w.box.sorter.prepare = () => Promise.reject(new MailSortRefused("NO"))
    const id = approved(w, twoGroups(10))
    const sorts = w.gate()
    expect(await sorts.execute(id)).toEqual({
      ok: false,
      code: "mailbox_refused",
    })
    expect(intentState(w, id)).toBe("failed")
    expect(statusOf(sorts, id)).toMatchObject({
      state: "failed",
      done: 0,
      endedBy: null,
      undoUntil: null,
    })
    expect(actions(w, id)).toEqual([
      "execute.started",
      "execute.failed.mailbox_refused",
    ])
    expect(await sorts.execute(id)).toMatchObject({ code: "invalid_state" })
    expect(sorts.undo(id)).toEqual({ ok: false, code: "nothing_to_undo" })
  })
})

describe("what allows a batch goes away while it runs", () => {
  const cases: [
    string,
    string,
    GateMailSortStatus["endedBy"],
    (w: World, id: string) => void,
  ][] = [
    [
      "its passkey is revoked",
      "missing_approval",
      "passkey",
      (w) =>
        w.db
          .prepare("UPDATE credentials SET revoked_at = ?")
          .run(new Date().toISOString()),
    ],
    [
      "its connector is turned off",
      "connector_unavailable",
      "connection",
      (w) => w.db.exec("UPDATE connectors SET enabled = 0 WHERE name='mail'"),
    ],
    [
      "its connector is pinned again without sorting",
      "connector_unavailable",
      "connection",
      (w) =>
        signedPin(
          w.db,
          manifest(
            "mail",
            MAIL_OPS.filter((op) => op.name !== "sort"),
            2
          )
        ),
    ],
    [
      "the owner lets eido only look at email",
      "closed",
      "rules",
      (w) => onlyLook(w, "area:email"),
    ],
    [
      "the owner lets eido only look at mail of someone on its list",
      "closed",
      "rules",
      (w) => onlyLook(w, "group:sender3"),
    ],
    [
      "its list row is changed",
      "hash_mismatch",
      "altered",
      (w) =>
        w.db.exec(
          `UPDATE mail_sort_lists SET list_json = replace(list_json, '"m39"', '"m44"')`
        ),
    ],
  ]

  it.each(cases)(
    "stops before the next chunk when %s",
    async (_name, code, endedBy, change) => {
      const w = open(45, 10)
      const id = approved(w, twoGroups(45, 5))
      let applied = 0
      w.box.at = (step) => {
        if (step === "applied" && ++applied === 2) change(w, id)
      }
      const sorts = w.gate()
      expect(await sorts.execute(id)).toEqual({
        ok: true,
        upstreamRef: null,
        result: { done: 20, skipped: { stopped: 20 }, ended: code },
      })
      expect(w.box.calls.apply).toHaveLength(2)
      expect(statusOf(sorts, id)).toMatchObject({
        state: "done",
        skipped: [{ reason: "stopped", count: 20 }],
        endedBy,
      })
      // Another gate says the same, also when only the counts of the batch are left.
      w.now.at = new Date(w.now.at.getTime() + 31 * 24 * 60 * 60 * 1000)
      const next = w.gate()
      next.resume()
      expect(
        w.db.prepare("SELECT COUNT(*) AS n FROM mail_sort_items").get()
      ).toEqual({ n: 0 })
      const later = statusOf(next, id)
      expect(later).toMatchObject({
        skipped: [{ reason: "stopped", count: 20 }],
        endedBy,
      })
      expect(validateGateMailSortStatus(later).ok).toBe(true)
      await next.close()
    }
  )

  it.each(cases.filter(([, code]) => code !== "hash_mismatch"))(
    "changes nothing when %s while the mailbox is read",
    async (_name, code, endedBy, change) => {
      const w = open(45, 10)
      const before = snapshot(w.box)
      const id = approved(w, twoGroups(45, 5))
      w.box.at = (step) => {
        if (step === "apply") change(w, id)
      }
      const sorts = w.gate()
      expect(await sorts.execute(id)).toEqual({ ok: false, code })
      expect(snapshot(w.box)).toBe(before)
      expect(intentState(w, id)).toBe("failed")
      expect(statusOf(sorts, id)).toMatchObject({ state: "failed", endedBy })
    }
  )

  it("counts what may have run as done, so that Undo covers it", async () => {
    const w = open(20, 10)
    const before = snapshot(w.box)
    const id = approved(w, twoGroups(20))
    let changed = 0
    w.box.at = (step) => {
      if (step === "changed" && ++changed === 4) {
        w.db.exec("UPDATE connectors SET enabled = 0 WHERE name='mail'")
        lost()
      }
    }
    const sorts = w.gate()
    expect(await sorts.execute(id)).toMatchObject({
      result: { done: 10, ended: "connector_unavailable" },
    })
    w.db.exec("UPDATE connectors SET enabled = 1 WHERE name='mail'")
    const undone = sorts.undo(id)
    if (!undone.ok) throw new Error(undone.code)
    await undone.done
    expect(snapshot(w.box)).toBe(before)
  })

  it("goes on under a new pin that still allows sorting", async () => {
    const w = open(45, 10)
    const id = approved(w, twoGroups(45, 5))
    let applied = 0
    w.box.at = (step) => {
      if (step === "applied" && ++applied === 1)
        signedPin(w.db, manifest("mail", MAIL_OPS, 2))
    }
    expect(await w.gate().execute(id)).toMatchObject({ result: { done: 40 } })
  })

  it("ends the run of a changed payload with an alert, and touches nothing more", async () => {
    const w = open(45, 10)
    const id = approved(w, twoGroups(45, 5))
    let applied = 0
    w.box.at = (step) => {
      if (step === "applied" && ++applied === 1)
        w.db.exec(
          "UPDATE intents SET payload_json = replace(payload_json, 'News', 'Else')"
        )
    }
    const sorts = w.gate()
    expect(await sorts.execute(id)).toMatchObject({
      result: { done: 10, ended: "hash_mismatch" },
    })
    expect(w.box.calls.apply).toHaveLength(1)
    expect(actions(w, id)).toContain("alert.hash_mismatch")
    expect(sorts.status(id)).toEqual({ ok: false, code: "hash_mismatch" })
    expect(sorts.undo(id)).toEqual({ ok: false, code: "hash_mismatch" })
  })
})

describe("rows that someone else wrote", () => {
  it("cannot add a message, and one that cannot be read is left alone", async () => {
    const w = open(45, 10)
    const id = approved(w, [{ name: "A", ids: ids(0, 40), change: RECEIPTS }])
    let applied = 0
    w.box.at = (step) => {
      if (step === "applied" && ++applied === 1) {
        const insert = w.db.prepare(
          "INSERT INTO mail_sort_items (intent_id, n, state, before_json) VALUES (?, ?, ?, ?)"
        )
        // Past the end of the list: there is no message at that place.
        insert.run(
          id,
          40,
          "claimed",
          '{"unread":true,"labelled":true,"left":true}'
        )
        insert.run(id, 15, "claimed", "not json")
        insert.run(id, 16, "claimed", '{"unread":"yes"}')
        insert.run(id, 17, "done", null)
      }
    }
    const sorts = w.gate()
    await sorts.execute(id)
    expect(w.box.messages.get("m40")?.place).toBe("inbox")
    // Someone said that m17 was done, so it was not touched.
    expect(w.box.messages.get("m17")?.place).toBe("inbox")
    expect(statusOf(sorts, id).done).toBe(40)

    const undone = sorts.undo(id)
    if (!undone.ok) throw new Error(undone.code)
    await undone.done
    // Nothing says what m17 was, so Undo leaves it and says so. The unreadable claims were taken
    // for new, and the mailbox told what those messages were.
    expect(statusOf(sorts, id)).toMatchObject({
      skipped: [{ reason: "refused", count: 1 }],
    })
    expect(w.box.calls.undo.flat()).not.toContain("m17")
    expect(w.box.calls.undo.flat()).not.toContain("m40")
    expect(w.box.messages.get("m15")).toMatchObject({ place: "inbox" })
  })
})

describe("two batches", () => {
  it("run one after another on one mailbox and side by side on two", async () => {
    const w = open(60, 10)
    const other = fakeMailbox("other", 10, messages(20))
    const sorts = w.gate({ sorters: [w.box.sorter, other.sorter] })
    const first = approved(w, [
      { name: "A", ids: ids(0, 30), change: RECEIPTS },
    ])
    const second = approved(w, [{ name: "B", ids: ids(30, 60), change: NEWS }])
    const third = approved(
      w,
      [{ name: "C", ids: ids(0, 20), change: RECEIPTS }],
      other
    )
    let go: (() => void) | undefined
    let step = 0
    w.box.at = () =>
      ++step === 5 ? new Promise<void>((done) => (go = done)) : undefined
    const runs = [first, second, third].map((id) => sorts.execute(id))
    await runs[2]
    expect(statusOf(sorts, third).state).toBe("done")
    expect(statusOf(sorts, first).state).toBe("running")
    // It waits its turn, and says so as part of the same thing: nothing is asked of the owner.
    expect(statusOf(sorts, second)).toMatchObject({ state: "running", done: 0 })
    go?.()
    await Promise.all(runs)
    expect(w.box.busiest).toBe(1)
    expect(statusOf(sorts, second).done).toBe(30)
  })

  it("over the same messages change each of them once", async () => {
    const w = open(20, 10)
    const sorts = w.gate()
    const groups = [{ name: "A", ids: ids(0, 20), change: RECEIPTS }]
    const [one, two] = [approved(w, groups), approved(w, groups)]
    await Promise.all([sorts.execute(one), sorts.execute(two)])
    expect(statusOf(sorts, two)).toMatchObject({
      state: "done",
      done: 0,
      skipped: [{ reason: "moved", count: 20 }],
      undoUntil: null,
    })
    expect([...w.box.changes.values()].every((n) => n === 1)).toBe(true)
  })
})

describe("stopping", () => {
  it("ends after the chunk that is under way, and what was done can be undone", async () => {
    const w = open(45, 10)
    const before = snapshot(w.box)
    const id = approved(w, twoGroups(45, 5))
    const sorts = w.gate()
    let changed = 0
    w.box.at = (step) => {
      if (step === "changed" && ++changed === 12) {
        expect(sorts.stop(id)).toBe(true)
        expect(sorts.stop(id)).toBe(true)
      }
    }
    expect(await sorts.execute(id)).toMatchObject({
      result: { done: 20, skipped: { stopped: 20 } },
    })
    expect(statusOf(sorts, id)).toMatchObject({
      state: "done",
      skipped: [{ reason: "stopped", count: 20 }],
      endedBy: null,
    })
    expect(actions(w, id)).toEqual([
      "execute.started",
      "mail.sort.stopped",
      "execute",
    ])
    expect(sorts.stop(id)).toBe(false)
    const undone = sorts.undo(id)
    if (!undone.ok) throw new Error(undone.code)
    await undone.done
    expect(snapshot(w.box)).toBe(before)
    expect(statusOf(sorts, id).state).toBe("undone")
  })

  it("is what the owner is told, also when the rules close in the same chunk", async () => {
    const w = open(45, 10)
    const id = approved(w, twoGroups(45, 5))
    const sorts = w.gate()
    let changed = 0
    w.box.at = (step) => {
      if (step === "changed" && ++changed === 14) {
        sorts.stop(id)
        onlyLook(w, "area:email")
        lost()
      }
    }
    expect(await sorts.execute(id)).toMatchObject({
      result: { ended: "closed" },
    })
    expect(statusOf(sorts, id)).toMatchObject({
      skipped: [{ reason: "stopped" }],
      endedBy: null,
    })
  })

  it("finishes a half done chunk first when the connection was lost in it", async () => {
    const w = open(45, 10)
    const id = approved(w, twoGroups(45, 5))
    const sorts = w.gate()
    let changed = 0
    w.box.at = (step) => {
      if (step === "changed" && ++changed === 14) {
        sorts.stop(id)
        lost()
      }
    }
    await sorts.execute(id)
    expect(statusOf(sorts, id).done).toBe(20)
    expect(
      [...w.box.messages.values()].filter((m) => m.place !== "inbox")
    ).toHaveLength(20)
  })

  it("ends a run that waits for the mailbox, and one that waits its turn, at once", async () => {
    const w = open(60, 10)
    const sorts = w.gate({ wait: undefined })
    const first = approved(w, [
      { name: "A", ids: ids(0, 30), change: RECEIPTS },
    ])
    const second = approved(w, [{ name: "B", ids: ids(30, 60), change: NEWS }])
    w.box.at = (step) => {
      if (step === "prepare") lost()
    }
    const runs = [sorts.execute(first), sorts.execute(second)]
    await settled()
    expect(statusOf(sorts, first).state).toBe("paused")
    expect(sorts.stop(second)).toBe(true)
    expect(statusOf(sorts, second)).toMatchObject({ state: "done", done: 0 })
    expect(sorts.stop(first)).toBe(true)
    expect(await Promise.all(runs)).toEqual([
      {
        ok: true,
        upstreamRef: null,
        result: { done: 0, skipped: { stopped: 30 } },
      },
      {
        ok: true,
        upstreamRef: null,
        result: { done: 0, skipped: { stopped: 30 } },
      },
    ])
    expect(w.box.calls.apply).toEqual([])
  })

  it("holds over a restart: only the chunk that was under way is finished", async () => {
    const w = open(45, 10)
    const id = approved(w, twoGroups(45, 5))
    let changed = 0
    w.box.at = (step) =>
      step === "changed" && ++changed === 25 ? never() : undefined
    const died = w.gate()
    void died.execute(id)
    await settled()
    expect(died.stop(id)).toBe(true)
    w.box.at = () => undefined
    const next = w.gate()
    next.resume()
    await next.execute(id)
    expect(statusOf(next, id)).toMatchObject({ state: "done", done: 30 })
    await next.close()
  })
})

describe("undo", () => {
  async function cleared(size = 45, chunk = 10) {
    const w = open(size, chunk)
    const before = snapshot(w.box)
    const sorts = w.gate()
    const id = approved(w, twoGroups(size, 5))
    await sorts.execute(id)
    return { w, sorts, id, before }
  }

  it("puts back a large batch, each message once, and only once", async () => {
    const { w, sorts, id, before } = await cleared(2_000, 150)
    const undone = sorts.undo(id)
    const again = sorts.undo(id)
    if (!undone.ok || !again.ok) throw new Error("not undone")
    expect(again.done).toBe(undone.done)
    expect(statusOf(sorts, id)).toMatchObject({
      state: "undoing",
      undoUntil: null,
    })
    expect(await undone.done).toEqual({
      ok: true,
      upstreamRef: null,
      result: { undone: 1_995 },
    })
    expect(snapshot(w.box)).toBe(before)
    expect([...w.box.putBacks.values()].every((n) => n === 1)).toBe(true)
    expect(statusOf(sorts, id)).toMatchObject({
      state: "undone",
      done: 1_995,
      undone: 1_995,
      undoUntil: null,
    })
    expect(sorts.undo(id)).toEqual({ ok: false, code: "nothing_to_undo" })
    expect(actions(w, id)).toEqual([
      "execute.started",
      "execute",
      "undo.started",
      "undo",
      "undo.refused.nothing_to_undo",
    ])
    expect(
      w.db.prepare("SELECT COUNT(*) AS n FROM execution_undos").get()
    ).toEqual({ n: 1 })
  })

  it("undoes one group, then the other, each once", async () => {
    const { w, sorts, id, before } = await cleared()
    const first = sorts.undo(id, 1)
    if (!first.ok) throw new Error(first.code)
    await first.done
    expect(statusOf(sorts, id)).toMatchObject({
      state: "done",
      undone: 20,
      groups: [{ undone: 0 }, { undone: 20 }],
    })
    expect(sorts.undo(id, 1)).toMatchObject({ code: "nothing_to_undo" })
    expect(sorts.undo(id, 7)).toMatchObject({ code: "nothing_to_undo" })
    const rest = sorts.undo(id)
    if (!rest.ok) throw new Error(rest.code)
    await rest.done
    expect(snapshot(w.box)).toBe(before)
    expect([...w.box.putBacks.values()].every((n) => n === 1)).toBe(true)
  })

  it("takes in a group that is asked for while another is put back", async () => {
    const { w, sorts, id, before } = await cleared()
    let asked = false
    w.box.at = (step) => {
      if (step === "put_back" && !asked) {
        asked = true
        expect(sorts.undo(id, 1).ok).toBe(true)
      }
    }
    const undone = sorts.undo(id, 0)
    if (!undone.ok) throw new Error(undone.code)
    await undone.done
    expect(snapshot(w.box)).toBe(before)
    expect(statusOf(sorts, id).state).toBe("undone")
  })

  it("leaves alone what the owner moved since, and says so", async () => {
    const { w, sorts, id } = await cleared()
    const moved = w.box.messages.get("m4")
    if (moved === undefined) throw new Error("no message")
    moved.place = "Taxes"
    w.box.messages.delete("m5")
    const undone = sorts.undo(id)
    if (!undone.ok) throw new Error(undone.code)
    await undone.done
    expect(moved).toMatchObject({ place: "Taxes", unread: false })
    expect(statusOf(sorts, id)).toMatchObject({
      state: "undone",
      undone: 38,
      skipped: [
        { reason: "gone", count: 1 },
        { reason: "moved", count: 1 },
      ],
    })
  })

  it("takes off only a label that eido put on", async () => {
    const w = open(10)
    const before = snapshot(w.box)
    const sorts = w.gate()
    const id = approved(w, [{ name: "A", ids: ids(0, 10), change: LABEL_ONLY }])
    await sorts.execute(id)
    expect(snapshot(w.box)).not.toBe(before)
    const undone = sorts.undo(id)
    if (!undone.ok) throw new Error(undone.code)
    await undone.done
    expect(snapshot(w.box)).toBe(before)
  })

  it("is refused while the batch still runs, and for one that never ran", async () => {
    const w = open(20, 10)
    const sorts = w.gate()
    const id = approved(w, twoGroups(20))
    expect(sorts.undo(id)).toEqual({ ok: false, code: "undo_not_allowed" })
    expect(sorts.undo("nothing")).toEqual({ ok: false, code: "not_found" })
    let refused: unknown
    w.box.at = (step) => {
      if (step === "changed") refused ??= sorts.undo(id)
    }
    await sorts.execute(id)
    expect(refused).toEqual({ ok: false, code: "undo_not_allowed" })
    expect(w.box.calls.undo).toEqual([])
  })

  it("ends in the same mailbox wherever the gate stopped in it", async () => {
    let count = 0
    {
      const { w, sorts, id } = await cleared(25, 5)
      w.box.at = () => {
        count++
      }
      const undone = sorts.undo(id)
      if (undone.ok) await undone.done
    }
    expect(count).toBe(4 * 2 + 20)
    for (let stop = 1; stop <= count; stop++) {
      const { w, sorts, id, before } = await cleared(25, 5)
      let step = 0
      w.box.at = () => (++step === stop ? never() : undefined)
      sorts.undo(id)
      await settled()
      expect(statusOf(sorts, id).state, `step ${String(stop)}`).toBe("undoing")
      w.box.at = () => undefined
      const next = w.gate()
      next.resume()
      await settled()
      expect(snapshot(w.box), `step ${String(stop)}`).toBe(before)
      expect(statusOf(next, id), `step ${String(stop)}`).toMatchObject({
        state: "undone",
        undone: 20,
      })
      expect([...w.box.putBacks.values()].every((n) => n === 1)).toBe(true)
      await next.close()
      worlds.splice(worlds.indexOf(w), 1)
      w.s.cleanup()
    }
  }, 120_000)

  it("ends the same wherever the gate stopped, with mail the owner moved by hand", async () => {
    const change = { ...NEWS, label: "Later" }
    const start = async () => {
      const w = open(12, 6)
      const before = snapshot(w.box)
      const sorts = w.gate()
      const id = approved(w, [{ name: "A", ids: ids(0, 12), change }])
      await sorts.execute(id)
      // Back in the inbox by hand, the label still on: one of the first chunk, all of the second.
      for (const n of ["m2", ...ids(6, 12)]) {
        const message = w.box.messages.get(n)
        if (message !== undefined) message.place = "inbox"
      }
      return { w, sorts, id, before }
    }
    let count = 0
    {
      const { w, sorts, id, before } = await start()
      w.box.at = () => {
        count++
      }
      const undone = sorts.undo(id)
      if (undone.ok) await undone.done
      expect(snapshot(w.box)).toBe(before)
    }
    for (let stop = 1; stop <= count; stop++) {
      const { w, sorts, id, before } = await start()
      let step = 0
      w.box.at = () => (++step === stop ? never() : undefined)
      sorts.undo(id)
      await settled()
      expect(statusOf(sorts, id), `step ${String(stop)}`).toMatchObject({
        state: "undoing",
        done: 12,
      })
      w.box.at = () => undefined
      const next = w.gate()
      next.resume()
      await settled()
      expect(snapshot(w.box), `step ${String(stop)}`).toBe(before)
      expect(statusOf(next, id), `step ${String(stop)}`).toMatchObject({
        state: "undone",
        undone: 12,
      })
      await next.close()
    }
  }, 120_000)

  it("leaves in the archive what the owner put there while the mailbox was away", async () => {
    const w = open(10)
    const sorts = w.gate()
    const id = approved(w, [{ name: "A", ids: ids(0, 10), change: LABEL_ONLY }])
    await sorts.execute(id)
    const archived = w.box.messages.get("m3")
    if (archived === undefined) throw new Error("no message")
    let tries = 0
    w.box.at = (step) => {
      if (step !== "undo" || ++tries > 2) return
      archived.place = "archive"
      lost()
    }
    const undone = sorts.undo(id)
    if (!undone.ok) throw new Error(undone.code)
    expect(await undone.done).toMatchObject({ result: { undone: 9 } })
    expect(archived).toMatchObject({
      place: "archive",
      labels: new Set(["Later"]),
    })
    expect(statusOf(sorts, id).skipped).toEqual([{ reason: "moved", count: 1 }])
  })

  it("sets nothing aside once the connector is off", async () => {
    const w = open(10)
    const sorts = w.gate()
    const id = approved(w, [{ name: "A", ids: ids(0, 10), change: LABEL_ONLY }])
    await sorts.execute(id)
    const before = snapshot(w.box)
    w.box.at = (step) => {
      if (step === "undo")
        w.db.exec("UPDATE connectors SET enabled = 0 WHERE name='mail'")
    }
    const undone = sorts.undo(id)
    if (!undone.ok) throw new Error(undone.code)
    expect(await undone.done).toEqual({
      ok: false,
      code: "connector_unavailable",
    })
    expect(snapshot(w.box)).toBe(before)
  })

  it("waits for a lost connection, and leaves what the mailbox refuses", async () => {
    const { w, sorts, id } = await cleared()
    w.box.refuses = new Set(["m7"])
    let lostOnce = false
    w.box.at = (step) => {
      if (step === "put_back" && !lostOnce) {
        lostOnce = true
        lost()
      }
    }
    const undone = sorts.undo(id)
    if (!undone.ok) throw new Error(undone.code)
    expect(await undone.done).toMatchObject({ result: { undone: 39 } })
    expect(w.waited).toEqual([5_000])
    expect(statusOf(sorts, id).skipped).toEqual([
      { reason: "refused", count: 1 },
    ])
  })

  it("hands the sorter what it noted, and says which messages a try was cut off on", async () => {
    const w = open(20, 10)
    const seen: unknown[] = []
    const apply = w.box.sorter.apply.bind(w.box.sorter)
    const undo = w.box.sorter.undo.bind(w.box.sorter)
    // Gmail also notes whether the folder's label was new to a message.
    w.box.sorter.apply = (items, change, journal) =>
      apply(items, change, (before) =>
        journal(
          new Map([...before].map(([id, b]) => [id, { ...b, filed: true }]))
        )
      )
    w.box.sorter.undo = (items, change, journal) => {
      seen.push(items.map(({ before, aside }) => [before.filed, aside]))
      return undo(items, change, journal)
    }
    const sorts = w.gate()
    const id = approved(w, [
      { name: "A", ids: ids(1, 3), change: { ...NEWS, label: "Later" } },
    ])
    await sorts.execute(id)
    // Only the first one has to leave the inbox again to lose its label.
    const first = w.box.messages.get("m1")
    if (first === undefined) throw new Error("no message")
    first.place = "inbox"
    let tries = 0
    w.box.at = (step) => {
      if (step === "undo" && ++tries === 1) lost()
      if (step === "set_aside" && tries === 2) lost()
    }
    const undone = sorts.undo(id)
    if (!undone.ok) throw new Error(undone.code)
    await undone.done
    expect(seen).toEqual([
      // The mailbox was away, so nothing was begun: the second try knows no more than the first.
      [
        [true, undefined],
        [true, undefined],
      ],
      [
        [true, undefined],
        [true, undefined],
      ],
      [
        [true, true],
        [true, undefined],
      ],
    ])
    expect(first).toMatchObject({ place: "inbox", labels: new Set() })
  })

  it("works after the passkey was revoked, and stops when the connector is turned off", async () => {
    const { w, sorts, id, before } = await cleared()
    w.db
      .prepare("UPDATE credentials SET revoked_at = ?")
      .run(new Date().toISOString())
    let calls = 0
    w.box.at = (step) => {
      if (step === "undone" && ++calls === 2)
        w.db.exec("UPDATE connectors SET enabled = 0 WHERE name='mail'")
    }
    const undone = sorts.undo(id)
    if (!undone.ok) throw new Error(undone.code)
    expect(await undone.done).toEqual({
      ok: false,
      code: "connector_unavailable",
    })
    expect(statusOf(sorts, id)).toMatchObject({ state: "done", undone: 20 })
    expect(sorts.undoable(id)).toBe(true)
    w.db.exec("UPDATE connectors SET enabled = 1 WHERE name='mail'")
    const rest = sorts.undo(id)
    if (!rest.ok) throw new Error(rest.code)
    await rest.done
    expect(snapshot(w.box)).toBe(before)
  })

  it("ends an undo that a restart finds without its list", async () => {
    const { w, sorts, id } = await cleared()
    w.box.at = never
    sorts.undo(id)
    await settled()
    w.db.exec("DELETE FROM mail_sort_lists")
    const next = w.gate()
    next.resume()
    await settled()
    expect(statusOf(next, id)).toMatchObject({ state: "done", undone: 0 })
    expect(actions(w, id).at(-1)).toBe("alert.hash_mismatch")
    await next.close()
  })
})

describe("what is kept, and how long", () => {
  const day = 24 * 60 * 60 * 1000
  const lists = (w: World) =>
    Number(
      w.db.prepare("SELECT COUNT(*) AS n FROM mail_sort_lists").get()?.["n"]
    )

  it("offers Undo for 30 days, then keeps only the counts", async () => {
    const w = open(20, 10)
    const sorts = w.gate()
    const id = approved(w, twoGroups(20))
    w.box.messages.delete("m0")
    await sorts.execute(id)
    const ended = w.now.at.getTime()
    w.now.at = new Date(ended + 30 * day - 1)
    sorts.resume()
    expect(sorts.undoable(id)).toBe(true)
    w.now.at = new Date(ended + 30 * day)
    expect(sorts.undoable(id)).toBe(false)
    expect(sorts.undo(id)).toMatchObject({ code: "nothing_to_undo" })
    const before = statusOf(sorts, id)
    const next = w.gate()
    next.resume()
    expect(lists(w)).toBe(0)
    expect(
      w.db.prepare("SELECT COUNT(*) AS n FROM mail_sort_items").get()
    ).toEqual({ n: 0 })
    expect(statusOf(next, id)).toMatchObject({
      state: "done",
      done: 19,
      skipped: [{ reason: "gone", count: 1 }],
      undoUntil: null,
      groups: before.groups.map(({ name, done }) => ({ name, done })),
    })
    expect(next.undo(id)).toMatchObject({ code: "nothing_to_undo" })
    await sorts.close()
    await next.close()
  })

  it("drops a list after a day once nothing waiting or done needs it", async () => {
    const w = open(30, 10)
    const rejected = proposed(w, [{ name: "B", ids: ids(5, 9), change: NEWS }])
    decidePending(w.db, rejected, "rejected", "approver")
    const broken = proposed(w, [{ name: "C", ids: ids(9, 12), change: NEWS }])
    w.db
      .prepare("UPDATE intents SET payload_json = '{' WHERE id = ?")
      .run(broken)
    const waiting = proposed(w, [{ name: "A", ids: ids(0, 5), change: NEWS }])
    expect(lists(w)).toBe(3)
    w.now.at = new Date()
    const early = w.gate()
    early.resume()
    expect(lists(w)).toBe(3)
    await early.close()
    w.now.at = new Date(Date.now() + day + 1000)
    const late = w.gate()
    late.resume()
    expect(lists(w)).toBe(1)
    w.approve(waiting)
    expect(await late.execute(waiting)).toMatchObject({ ok: true })
    await late.close()
  })
})

describe("status", () => {
  it("shows a waiting batch from its list, and nothing when the list was changed", () => {
    const w = open(10)
    const sorts = w.gate()
    const id = proposed(w, twoGroups(10))
    expect(statusOf(sorts, id)).toMatchObject({
      state: "waiting",
      total: 10,
      done: 0,
      undoUntil: null,
    })
    expect(sorts.status("nothing")).toEqual({ ok: false, code: "not_found" })
    decidePending(w.db, id, "rejected", "approver")
    expect(statusOf(sorts, id).state).toBe("rejected")
    const other = proposed(w, [{ name: "A", ids: ids(0, 4), change: NEWS }])
    w.db.exec("UPDATE mail_sort_lists SET list_json = list_json || ' '")
    expect(sorts.status(other)).toEqual({ ok: false, code: "hash_mismatch" })
  })
})

it("tells a locked keychain from a lost pin", async () => {
  const w = open(20, 10)
  const id = approved(w, twoGroups(20))
  const prepare = w.db.prepare.bind(w.db)
  let locked = 0
  let applied = 0
  w.box.at = (step) => {
    if (step === "applied" && ++applied === 1) locked = 2
  }
  // The checkpoint denies every read of a pin while the keychain is locked.
  w.db.prepare = (sql: string) => {
    if (locked > 0 && sql.includes("FROM connectors WHERE enabled = 1")) {
      locked--
      throw new checkpoint.ControlStateError("keychain_locked")
    }
    return prepare(sql)
  }
  const sorts = w.gate()
  await sorts.execute(id)
  expect(w.waited).toEqual([5_000, 10_000])
  expect(statusOf(sorts, id)).toMatchObject({ done: 20, skipped: [] })
})
