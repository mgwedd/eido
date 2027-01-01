import { GateRequestError, GateUnavailableError } from "@eido/gate"
import type {
  AssistantWorkAnswer,
  AssistantWorkClient,
  AssistantWorkJob,
} from "@eido/gate"
import { CLOSED_RULES } from "@eido/schemas"
import type { LogFields, LogLevel } from "@eido/schemas"
import { afterEach, describe, expect, test } from "vitest"
import { startAssistantWork } from "./work-poller"
import type { AssistantWorkPoller } from "./work-poller"

const TRACKING: AssistantWorkAnswer = {
  owed: { count: 1, oldestDays: 2 },
  waiting: { count: 0, oldestDays: null },
  threads: [],
}

const job = (id: string): AssistantWorkJob => ({
  id,
  job: { kind: "reply_tracking", party: "claude", layers: [CLOSED_RULES] },
})

type Step = AssistantWorkJob[] | Error

/**
 * A gate that answers each poll with the next step, then waits on the signal like an idle
 * long-poll. `answered` records every posted answer; `failAnswer` makes posting one fail.
 */
function fakeGate(steps: Step[], failAnswer?: Error) {
  const answered: [string, AssistantWorkAnswer][] = []
  let polls = 0
  let drained: () => void = () => undefined
  const idle = new Promise<void>((resolve) => {
    drained = resolve
  })
  const client: AssistantWorkClient = {
    next: (signal) => {
      polls++
      const step = steps.shift()
      if (step instanceof Error) return Promise.reject(step)
      if (step !== undefined) return Promise.resolve(step)
      drained()
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new GateUnavailableError("aborted"))
        })
      })
    },
    answer: (id, body) => {
      answered.push([id, body])
      return failAnswer === undefined
        ? Promise.resolve()
        : Promise.reject(failAnswer)
    },
  }
  return { client, answered, idle, polls: () => polls }
}

let poller: AssistantWorkPoller | undefined
afterEach(async () => {
  await poller?.stop()
  poller = undefined
})

/** Waits until the gate is drained, then stops, which waits for answers still being posted. */
async function drained(gate: { idle: Promise<void> }): Promise<void> {
  await gate.idle
  await poller?.stop()
  poller = undefined
}

function logged() {
  const lines: [string, LogFields | undefined, LogLevel | undefined][] = []
  return {
    lines,
    log: (event: string, fields?: LogFields, level?: LogLevel) => {
      lines.push([event, fields, level])
    },
  }
}

describe("startAssistantWork", () => {
  test("answers each job with what the handler returns", async () => {
    const gate = fakeGate([[job("one"), job("two")]])
    const { log, lines } = logged()
    poller = startAssistantWork({
      client: gate.client,
      handle: () => TRACKING,
      log,
    })
    await drained(gate)
    expect(gate.answered).toEqual([
      ["one", TRACKING],
      ["two", TRACKING],
    ])
    expect(lines).toEqual([])
  })

  test("answers a job the handler cannot answer as failed, and keeps going", async () => {
    const gate = fakeGate([[job("bad")], [job("good")]])
    const { log, lines } = logged()
    let calls = 0
    poller = startAssistantWork({
      client: gate.client,
      handle: () => {
        calls++
        if (calls === 1) throw new Error("database is locked")
        return TRACKING
      },
      log,
    })
    await drained(gate)
    expect(gate.answered).toEqual([
      ["bad", { failed: true }],
      ["good", TRACKING],
    ])
    expect(lines).toEqual([
      ["assistant_work.job_failed", { kind: "reply_tracking" }, "warn"],
    ])
  })

  test("logs an answer the gate refuses and polls again", async () => {
    const gate = fakeGate(
      [[job("late")]],
      new GateRequestError(404, "not_found", "no such job")
    )
    const { log, lines } = logged()
    poller = startAssistantWork({
      client: gate.client,
      handle: () => TRACKING,
      log,
    })
    await drained(gate)
    expect(lines).toEqual([
      [
        "assistant_work.answer_failed",
        { kind: "reply_tracking", status: 404 },
        "warn",
      ],
    ])
    expect(gate.polls()).toBe(2)
  })

  test("waits and retries when the gate runs without the assistant or is down, logging each change once", async () => {
    const absent = new GateRequestError(404, "not_found", "not found")
    const down = new GateUnavailableError("connect ENOENT")
    const gate = fakeGate([absent, absent, down, [job("back")]])
    const { log, lines } = logged()
    poller = startAssistantWork({
      client: gate.client,
      handle: () => TRACKING,
      log,
      absentRetryMs: 1,
      failedRetryMs: 1,
    })
    await drained(gate)
    expect(gate.answered).toEqual([["back", TRACKING]])
    expect(lines).toEqual([
      ["assistant_work.absent", { status: 404 }, "warn"],
      ["assistant_work.failing", {}, "warn"],
      ["assistant_work.polling", {}, "info"],
    ])
  })

  test("stop ends a retry wait at once", async () => {
    const gate = fakeGate([new GateRequestError(500, "internal", "boom")])
    const { log, lines } = logged()
    poller = startAssistantWork({
      client: gate.client,
      handle: () => TRACKING,
      log,
      failedRetryMs: 60_000,
    })
    await new Promise((resolve) => setImmediate(resolve))
    await poller.stop()
    poller = undefined
    expect(gate.polls()).toBe(1)
    expect(lines).toEqual([["assistant_work.failing", { status: 500 }, "warn"]])
  })

  test("stop ends a waiting poll without logging a failure", async () => {
    const gate = fakeGate([])
    const { log, lines } = logged()
    poller = startAssistantWork({
      client: gate.client,
      handle: () => TRACKING,
      log,
    })
    await gate.idle
    await poller.stop()
    poller = undefined
    expect(lines).toEqual([])
  })

  test("answers a slow job beside the next poll's quick one, and stop waits for it", async () => {
    const ask: AssistantWorkJob = {
      id: "slow",
      job: {
        kind: "ask",
        question: "Was the invoice paid?",
        party: "claude",
        layers: [{ edition: 1, dial: 0, groups: [], lines: [] }],
      },
    }
    const gate = fakeGate([[ask], [job("quick")]])
    let release: () => void = () => undefined
    const slow = new Promise<AssistantWorkAnswer>((resolve) => {
      release = () => {
        resolve({ status: "answered", answer: "Yes.", used: [] })
      }
    })
    poller = startAssistantWork({
      client: gate.client,
      handle: (work) => (work.kind === "ask" ? slow : TRACKING),
      log: () => undefined,
    })
    await gate.idle
    await new Promise((resolve) => setImmediate(resolve))
    expect(gate.answered).toEqual([["quick", TRACKING]])
    const stopping = poller.stop()
    poller = undefined
    release()
    await stopping
    expect(gate.answered).toEqual([
      ["quick", TRACKING],
      ["slow", { status: "answered", answer: "Yes.", used: [] }],
    ])
  })

  test("hands each job a signal that aborts when the poller stops", async () => {
    const gate = fakeGate([[job("slow")]])
    let seen: AbortSignal | undefined
    poller = startAssistantWork({
      client: gate.client,
      handle: (_work, signal) => {
        seen = signal
        return new Promise<AssistantWorkAnswer>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("stopped"))
          })
        })
      },
      log: () => undefined,
    })
    await gate.idle
    await new Promise((resolve) => setImmediate(resolve))
    expect(seen?.aborted).toBe(false)
    await poller.stop()
    poller = undefined
    expect(seen?.aborted).toBe(true)
    expect(gate.answered).toEqual([["slow", { failed: true }]])
  })
})
