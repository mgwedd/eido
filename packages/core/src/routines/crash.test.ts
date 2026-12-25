import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { fakeModel } from "../access/access.test-support"
import { openDataDb } from "../ledger/db"
import {
  DAILY,
  EMAIL,
  TODO,
  fakeRoutineGate,
  inForce,
  reached,
  routine,
  runsOf,
  scheduled,
} from "./routines.test-support"
import type { FakeRoutineGate } from "./routines.test-support"
import type { RoutineGate } from "./types"

// Core is killed at every point of a run, one after the other: before and after each statement it
// sends to its database and each call to the gate. What the gate and the file hold then is what the
// next start finds.

const FIRST = "2027-02-01T14:00:00.000Z"
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-routines-"))
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

/** Counts down to the moment core dies. After it nothing works, not even a rollback. */
function killer(after: number) {
  let left = after
  const step = (): void => {
    if (left <= 0) throw new Error("killed")
    left -= 1
  }
  const guarded = <T extends object>(target: T, names: readonly string[]): T =>
    new Proxy(target, {
      get(object, name) {
        const value: unknown = Reflect.get(object, name)
        if (typeof value !== "function") return value
        return (...args: unknown[]): unknown => {
          const counts = names.includes(String(name))
          if (counts) step()
          const result: unknown = Reflect.apply(value, object, args)
          return name === "prepare" && result !== null
            ? guarded(result as object, ["run", "get", "all"])
            : result
        }
      },
    })
  return {
    died: () => left <= 0,
    db: (db: DatabaseSync) => guarded(db, ["exec"]),
    gate: (gate: RoutineGate): RoutineGate => {
      const around =
        <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
        async (...args: A): Promise<R> => {
          step()
          const answer = await call(...args)
          // The gate has stored it by now, and core dies before it hears so.
          step()
          return answer
        }
      return {
        list: around(gate.list),
        check: around(gate.check),
        propose: around(gate.propose),
        alert: around(gate.alert),
      }
    },
  }
}

const writer = () =>
  fakeModel({
    reply: () =>
      JSON.stringify({
        result: "intents",
        intents: [{ kind: "things.add_todo", args: { title: "Call Rowan" } }],
      }),
  })

const STEPS = [
  EMAIL,
  TODO,
  { do: "write" as const, request: "Add a to-do to call Rowan" },
]

function template(): string {
  const path = join(dir, "template.db")
  openDataDb(path).close()
  return path
}

/** Runs core until it dies after `points` points, then starts it again and lets it finish. */
async function killedAfter(
  points: number,
  from: string,
  steps: Parameters<typeof routine>[0]
): Promise<{ died: boolean; db: DatabaseSync; gate: FakeRoutineGate }> {
  const path = join(dir, `run-${String(points)}.db`)
  copyFileSync(from, path)
  const gate = fakeRoutineGate(
    inForce(
      routine({ when: DAILY, alert: true, ...steps }),
      "2027-02-01T00:00:00.000Z"
    )
  )
  gate.now = () => new Date(FIRST)
  const doomed = openDataDb(path)
  const kill = killer(points)
  let first: ReturnType<typeof scheduled> | undefined
  try {
    first = scheduled(kill.db(doomed), kill.gate(gate), FIRST, {
      model: reached(writer()),
    })
    await first.settled()
  } catch {
    // Killed before the first tick.
  }
  first?.s.stop()
  const died = kill.died()
  // A connection that ends inside a transaction leaves nothing of it in the file.
  doomed.close()
  const db = openDataDb(path)
  const next = scheduled(db, gate, "2027-02-01T14:01:00.000Z", {
    model: reached(writer()),
  })
  await next.settled()
  await next.at("2027-02-01T14:02:00.000Z")
  next.s.stop()
  expect(next.errors).toEqual([])
  return { died, db, gate }
}

test("invariant: a run cut off at any point happens once, and all of it", async () => {
  const from = template()
  let points = 0
  for (; ; points += 1) {
    const { died, db, gate } = await killedAfter(points, from, { steps: STEPS })
    expect(
      gate.proposals.map(({ slot, step }) => [slot, step]),
      `killed after ${String(points)}`
    ).toEqual([
      ["2027-02-01", 0],
      ["2027-02-01", 1],
      ["2027-02-01", 2],
    ])
    expect(runsOf(db)).toEqual([
      {
        slot: "2027-02-01",
        state: "done",
        steps: ["proposed", "proposed", "proposed"],
      },
    ])
    expect(gate.alerts).toHaveLength(1)
    db.close()
    if (!died) break
  }
  // Every statement and gate call of a run of three steps, and not only its first.
  expect(points).toBeGreaterThan(40)
}, 120_000)

test("a brief cut off at any point is made once that day", async () => {
  const from = template()
  for (let points = 0; ; points += 1) {
    const { died, db } = await killedAfter(points, from, {
      steps: [{ do: "brief" }],
    })
    expect(db.prepare("SELECT for_date FROM briefs").all()).toEqual([
      { for_date: "2027-02-01" },
    ])
    expect(runsOf(db)[0]).toMatchObject({ state: "done", steps: ["done"] })
    db.close()
    if (!died) break
  }
}, 120_000)
