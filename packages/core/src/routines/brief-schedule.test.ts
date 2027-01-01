import type { DatabaseSync } from "node:sqlite"
import { BRIEF_ROUTINE } from "@eido/schemas"
import type { GateRoutine } from "@eido/schemas"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { fakeModel } from "../access/access.test-support"
import { generateBrief, getBrief, getLatestBrief } from "../brief/index"
import { CONFIG, NOW, fixture } from "../brief/brief.test-support"
import {
  DAILY,
  fakeRoutineGate,
  inForce,
  reached,
  runsOf,
  scheduled,
} from "./routines.test-support"
import type { FakeRoutineGate } from "./routines.test-support"
import type { RoutineSchedulerDeps } from "./schedule"

// The morning brief is a routine like any other, and still comes as it did when it had a clock of its
// own: in Zurich at 07:00.

let db: DatabaseSync
let gate: FakeRoutineGate
const FROM_THE_START = "2026-01-01T00:00:00.000Z"

beforeEach(async () => {
  ;({ db } = await fixture())
  gate = fakeRoutineGate(inForce(BRIEF_ROUTINE, FROM_THE_START))
})

const zurich = (start: string, deps: Partial<RoutineSchedulerDeps> = {}) =>
  scheduled(db, gate, start, {
    timezone: () => Promise.resolve(CONFIG.timezone),
    ...deps,
  })
const count = (): unknown =>
  db.prepare("SELECT COUNT(*) AS n FROM briefs").get()?.["n"]
const madeAt = (): string | undefined => getLatestBrief(db)?.generatedAt
/** A brief of the day before, so that only the one of the day itself is still to come. */
const yesterdays = () =>
  generateBrief(db, new Date("2026-11-01T06:00:00.000Z"), CONFIG)

describe("the morning brief", () => {
  test("is made once the local clock passes its time and not before", async () => {
    await yesterdays()
    // 05:30 in Zurich.
    const h = zurich("2026-11-02T04:30:00.000Z")
    await h.settled()
    await h.at("2026-11-02T05:59:00.000Z")
    expect(getLatestBrief(db)?.forDate).toBe("2026-11-01")
    await h.at("2026-11-02T06:00:00.000Z")
    expect(getLatestBrief(db)).toMatchObject({
      forDate: "2026-11-02",
      generatedAt: "2026-11-02T06:00:00.000Z",
    })
    await h.at("2026-11-02T09:00:00.000Z")
    expect(count()).toBe(2)
    await h.at("2026-11-03T06:00:00.000Z")
    expect(count()).toBe(3)
    h.s.stop()
    expect(h.state.stopped).toBe(true)
  })

  test("is made at the start when today's is missing", async () => {
    const h = zurich("2026-11-02T10:00:00.000Z")
    await h.settled()
    expect(getLatestBrief(db)?.forDate).toBe("2026-11-02")
  })

  test("that exists already is left as it is", async () => {
    const stored = await generateBrief(db, NOW, CONFIG)
    const h = zurich("2026-11-02T16:00:00.000Z")
    await h.settled()
    expect(getLatestBrief(db)).toEqual(stored)
  })

  test("missed all of yesterday, is not made early for today", async () => {
    // Yesterday's never came. At 05:00 the facts of today are not there yet.
    const h = zurich("2026-11-02T04:00:00.000Z")
    await h.settled()
    expect(count()).toBe(0)
    expect(runsOf(db, "morning-brief")).toEqual([
      {
        slot: "2026-11-01",
        state: "skipped",
        leftOut: "newer",
        steps: [],
      },
    ])
    await h.run("2026-11-02T05:58:00.000Z", "2026-11-02T06:00:00.000Z")
    expect(madeAt()).toBe("2026-11-02T06:00:00.000Z")
  })

  test("missed on the last date of the routine is made the day after", async () => {
    await yesterdays()
    gate.routines = [
      inForce(
        { ...BRIEF_ROUTINE, ends: { type: "date", date: "2026-11-02" } },
        FROM_THE_START
      ),
    ]
    const h = zurich("2026-11-03T08:00:00.000Z")
    await h.settled()
    expect(runsOf(db, "morning-brief")[0]).toMatchObject({
      slot: "2026-11-02",
      state: "done",
      steps: ["done"],
    })
    expect(madeAt()).toBe("2026-11-03T08:00:00.000Z")
  })

  test("comes at its time while the gate is down, after a restart too", async () => {
    gate.down = true
    const h = zurich("2026-11-02T05:59:00.000Z")
    await h.at("2026-11-02T06:00:00.000Z")
    expect(madeAt()).toBe("2026-11-02T06:00:00.000Z")
    h.s.stop()
    // The owner has moved it to 08:00 since, and the gate was last heard then.
    gate.down = false
    gate.routines = [
      inForce(
        { ...BRIEF_ROUTINE, when: { ...DAILY, time: "08:00" } },
        "2026-11-02T12:00:00.000Z"
      ),
    ]
    const later = zurich("2026-11-02T12:01:00.000Z")
    await later.settled()
    later.s.stop()
    gate.down = true
    const restarted = zurich("2026-11-03T06:59:00.000Z")
    await restarted.settled()
    expect(getBrief(db, "2026-11-03")).toBeUndefined()
    await restarted.at("2026-11-03T07:00:00.000Z")
    expect(madeAt()).toBe("2026-11-03T07:00:00.000Z")
  })

  test("goes ahead of a routine that keeps the model busy", async () => {
    gate.routines = [
      inForce(
        {
          id: "ask",
          name: "Ask",
          on: true,
          when: { ...DAILY, time: "07:00" },
          steps: [{ do: "ask", question: "What came in?" }],
          alert: false,
        },
        FROM_THE_START
      ),
      inForce(BRIEF_ROUTINE, FROM_THE_START),
    ]
    const made: (string | undefined)[] = []
    const h = zurich("2026-11-02T06:00:00.000Z", {
      model: () => {
        made.push(madeAt())
        return Promise.reject(new Error("still loading"))
      },
    })
    await h.settled()
    expect(made).toEqual(["2026-11-02T06:00:00.000Z"])
  })

  test("comes at its time while the model still works on what came before it", async () => {
    await yesterdays()
    const ask: GateRoutine = {
      id: "ask",
      name: "Ask",
      on: true,
      when: { ...DAILY, time: "06:59" },
      steps: [
        { do: "todo", title: "Water the plants" },
        { do: "ask", question: "What came in?" },
        { do: "todo", title: "Feed the cat" },
      ],
      alert: false,
    }
    gate.routines = [
      inForce(ask, "2026-11-02T00:00:00.000Z"),
      inForce(
        {
          ...ask,
          id: "todo",
          when: { ...DAILY, time: "07:00", missed: "skip" },
          steps: [{ do: "todo", title: "Open the door" }],
        },
        "2026-11-02T00:00:00.000Z"
      ),
      // It asks too, but only after the brief is there.
      inForce(
        {
          ...BRIEF_ROUTINE,
          steps: [{ do: "brief" }, { do: "ask", question: "What came in?" }],
        },
        "2026-11-02T00:00:00.000Z"
      ),
    ]
    const asked = vi.fn()
    const h = zurich("2026-11-02T05:58:00.000Z", {
      model: reached(
        fakeModel({
          before: (_request, options) =>
            new Promise((_resolve, reject) => {
              asked()
              options?.signal?.addEventListener("abort", () =>
                reject(new Error("cut"))
              )
            }),
        })
      ),
    })
    await h.settled()
    h.nudge("2026-11-02T05:59:00.000Z")
    await vi.waitFor(() => expect(asked).toHaveBeenCalled())
    for (let minute = 0; minute <= 20; minute += 1) {
      h.nudge(`2026-11-02T06:${String(minute).padStart(2, "0")}:00.000Z`)
      await vi.waitFor(() =>
        expect(runsOf(db, "todo")).toEqual([
          { slot: "2026-11-02", state: "done", steps: ["proposed"] },
        ])
      )
    }
    expect(madeAt()).toBe("2026-11-02T06:00:00.000Z")
    // One question at a time, and one worker for each run.
    expect(asked).toHaveBeenCalledTimes(1)
    const titles = () =>
      gate.proposals.map(
        ({ routineId, step }) => `${routineId} ${String(step)}`
      )
    expect(titles()).toEqual(["ask 0", "todo 0"])
    h.s.stop()
    await h.settled()
    expect(h.errors).toEqual([])

    const again = zurich("2026-11-02T06:21:00.000Z", {
      model: reached(
        fakeModel({
          reply: () => JSON.stringify({ terms: ["roof"], wants: "find" }),
        })
      ),
    })
    await again.settled()
    await again.at("2026-11-02T06:22:00.000Z")
    expect(titles()).toEqual(["ask 0", "todo 0", "ask 2"])
    expect(gate.asked).toBe(3)
    expect(count()).toBe(2)
    for (const id of ["ask", "morning-brief"])
      expect(runsOf(db, id)[0]).toMatchObject({
        slot: "2026-11-02",
        state: "done",
      })
  })

  test("that fails is tried again the next minute", async () => {
    db.exec("ALTER TABLE briefs RENAME TO briefs_away")
    const h = zurich("2026-11-02T06:00:00.000Z")
    await h.settled()
    expect(h.errors).toHaveLength(1)
    db.exec("ALTER TABLE briefs_away RENAME TO briefs")
    await h.at("2026-11-02T06:01:00.000Z")
    expect(madeAt()).toBe("2026-11-02T06:01:00.000Z")
  })

  test("is read for right before it is made, and not otherwise", async () => {
    const briefs: (string | undefined)[] = []
    const h = zurich(NOW.toISOString(), {
      beforeReading: () => {
        briefs.push(getLatestBrief(db)?.forDate)
        return Promise.resolve()
      },
    })
    await h.settled()
    await h.at("2026-11-02T12:01:00.000Z")
    expect(briefs).toEqual([undefined])
    expect(getLatestBrief(db)?.forDate).toBe("2026-11-02")
  })
})

describe("the scheduler", () => {
  test("reports a tick that fails and keeps ticking", async () => {
    const h = zurich(NOW.toISOString(), {
      timezone: () => Promise.resolve("Mars/Base"),
    })
    await h.settled()
    await h.at("2026-11-02T12:01:00.000Z")
    expect(h.errors).toHaveLength(2)
    expect(h.errors[0]).toBeInstanceOf(RangeError)
  })

  test("drops a tick while the last one is in flight", async () => {
    let calls = 0
    let release: () => void = () => undefined
    const h = zurich(NOW.toISOString(), {
      timezone: () => {
        calls += 1
        return new Promise((resolve) => {
          release = () => resolve(CONFIG.timezone)
        })
      },
    })
    h.nudge("2026-11-02T12:01:00.000Z")
    expect(calls).toBe(1)
    release()
    await h.settled()
    expect(getLatestBrief(db)?.forDate).toBe("2026-11-02")
  })
})

describe("after a start or a wake the brief", () => {
  /** With inputs that report as the test says. */
  function held(start: string) {
    const state = { ready: false, asked: [] as string[] }
    const h = zurich(start, {
      inputsReady: (since) => {
        state.asked.push(since.toISOString())
        return Promise.resolve(state.ready)
      },
    })
    return { ...h, inputs: state }
  }

  test("waits for the inputs", async () => {
    const h = held("2026-11-02T08:00:00.000Z")
    await h.settled()
    await h.at("2026-11-02T08:01:00.000Z")
    expect(madeAt()).toBeUndefined()
    expect(h.inputs.asked).toEqual([
      "2026-11-02T08:00:00.000Z",
      "2026-11-02T08:00:00.000Z",
    ])
    h.inputs.ready = true
    await h.at("2026-11-02T08:02:00.000Z")
    expect(madeAt()).toBe("2026-11-02T08:02:00.000Z")
  })

  test("is made ten minutes after the start when the inputs never catch up", async () => {
    const h = held("2026-11-02T08:00:00.000Z")
    await h.run("2026-11-02T08:00:00.000Z", "2026-11-02T08:09:00.000Z")
    expect(madeAt()).toBeUndefined()
    await h.at("2026-11-02T08:10:00.000Z")
    expect(madeAt()).toBe("2026-11-02T08:10:00.000Z")
  })

  test("is on time on a Mac that was awake before, whatever the inputs say", async () => {
    await yesterdays()
    // 06:45 to 07:00 in Zurich.
    const h = held("2026-11-02T05:45:00.000Z")
    await h.run("2026-11-02T05:45:00.000Z", "2026-11-02T06:00:00.000Z")
    expect(madeAt()).toBe("2026-11-02T06:00:00.000Z")
  })

  test("waits for syncs that ended after the sleep", async () => {
    const h = held("2026-11-01T21:00:00.000Z")
    h.inputs.ready = true
    // The first tick makes that day's brief; the Mac then sleeps until 08:30.
    await h.run("2026-11-01T21:00:00.000Z", "2026-11-01T21:20:00.000Z")
    h.inputs.ready = false
    h.inputs.asked = []
    await h.at("2026-11-02T07:30:00.000Z")
    expect(h.inputs.asked).toEqual(["2026-11-01T21:23:00.000Z"])
    expect(getLatestBrief(db)?.forDate).toBe("2026-11-01")
    h.inputs.ready = true
    await h.at("2026-11-02T07:31:00.000Z")
    expect(madeAt()).toBe("2026-11-02T07:31:00.000Z")
  })

  test("starts a new wait when the Mac wakes during the check", async () => {
    const answers: ((ready: boolean) => void)[] = []
    const h = zurich("2026-11-02T08:00:00.000Z", {
      inputsReady: () => new Promise((resolve) => answers.push(resolve)),
    })
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    h.nudge("2026-11-02T10:00:00.000Z")
    answers[0]?.(true)
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    expect(madeAt()).toBeUndefined()
    answers[1]?.(true)
    await h.settled()
    expect(madeAt()).toBe("2026-11-02T10:00:00.000Z")
  })

  test("and a question that waited for the same inputs both go on", async () => {
    gate.routines = [
      inForce(BRIEF_ROUTINE, FROM_THE_START),
      inForce(
        {
          ...BRIEF_ROUTINE,
          id: "ask",
          steps: [{ do: "ask", question: "What came in?" }],
        },
        FROM_THE_START
      ),
    ]
    const answers: ((ready: boolean) => void)[] = []
    const h = zurich("2026-11-02T08:00:00.000Z", {
      inputsReady: () => new Promise((resolve) => answers.push(resolve)),
    })
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    h.nudge("2026-11-02T08:01:00.000Z")
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    answers[0]?.(true)
    await vi.waitFor(() => expect(madeAt()).toBe("2026-11-02T08:01:00.000Z"))
    answers[1]?.(true)
    await h.settled()
    expect(runsOf(db, "ask")[0]?.state).toBe("done")
  })
})
