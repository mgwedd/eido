import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  forgetQueue,
  loadHistory,
  loadQueue,
  rejectIntent,
} from "../lib/queue/api"

afterEach(() => vi.unstubAllGlobals())

const stub = (response: Response | Error) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      response instanceof Error
        ? Promise.reject(response)
        : Promise.resolve(response)
    )
  )

const intent = (id: string, createdAt: string) => ({
  id,
  kind: "email.send",
  tier: "approval",
  state: "pending",
  origin: "task",
  createdAt,
})

const lapsedAnswer = () =>
  Response.json(
    { code: "lapsed", message: "It waited too long." },
    { status: 409 }
  )

describe("queue api", () => {
  test("the queue is ordered oldest first", async () => {
    stub(
      Response.json({
        intents: [
          intent("new", "2026-10-18T00:00:00.000Z"),
          intent("old", "2026-10-01T00:00:00.000Z"),
        ],
      })
    )
    const result = await loadQueue()
    expect(result.ok && result.value.map(({ id }) => id)).toEqual([
      "old",
      "new",
    ])
    // A gate from before lapses sends no list of them.
    expect(result.ok && result.lapsed).toBeUndefined()
  })

  test("says how many wait in all only when that is more than are listed", async () => {
    const intents = [intent("a", "2026-10-18T00:00:00.000Z")]
    stub(Response.json({ intents, total: 640 }))
    expect(await loadQueue()).toMatchObject({ ok: true, total: 640 })
    stub(Response.json({ intents, total: 1 }))
    expect(await loadQueue()).not.toHaveProperty("total")
  })

  test("an unreadable list is a failure, not an empty queue", async () => {
    stub(Response.json({ nope: true }))
    expect(await loadQueue()).toEqual({ ok: false, status: 502 })
  })

  test("a 401 keeps its status", async () => {
    stub(new Response(null, { status: 401 }))
    expect(await loadHistory("i")).toEqual({ ok: false, status: 401 })
  })

  test("a network error is reported as such", async () => {
    stub(new TypeError("down"))
    expect(await loadQueue()).toEqual({ ok: false, status: "network" })
  })

  test("turning down one that lapsed says so, and one that was decided does not", async () => {
    stub(lapsedAnswer())
    expect(await rejectIntent("i")).toEqual({
      ok: false,
      error: { code: "lapsed", message: "It waited too long." },
    })
    stub(
      Response.json({ code: "already_decided", message: "x" }, { status: 409 })
    )
    expect(await rejectIntent("i")).toMatchObject({
      ok: false,
      error: { code: "already_decided" },
    })
  })
})

describe("one read for everyone who asks what waits", () => {
  /** Every request made, answered when the test says so. A stopped one fails, as in a browser. */
  let requests: {
    signal: AbortSignal
    answer: (...ids: string[]) => void
    refuse: () => void
  }[]
  const signals: AbortController[] = []

  beforeEach(() => {
    requests = []
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_: string, { signal }: { signal: AbortSignal }) =>
          new Promise<Response>((resolve, reject) => {
            signal.addEventListener("abort", () =>
              reject(new DOMException("stopped", "AbortError"))
            )
            requests.push({
              signal,
              answer: (...ids) =>
                resolve(
                  Response.json({
                    intents: ids.map((id) =>
                      intent(id, "2026-10-18T00:00:00.000Z")
                    ),
                  })
                ),
              refuse: () => resolve(new Response(null, { status: 503 })),
            })
          })
      )
    )
  })
  afterEach(() => {
    for (const controller of signals.splice(0)) controller.abort()
    vi.useRealTimers()
  })

  /** Someone who shows the list until they leave. */
  const reader = (options?: { anew?: boolean }) => {
    const controller = new AbortController()
    signals.push(controller)
    return {
      ids: loadQueue(controller.signal, options).then((result) =>
        result.ok ? result.value.map(({ id }) => id) : result.status
      ),
      leave: () => controller.abort(),
    }
  }
  const later = () => new Promise((resolve) => setTimeout(resolve, 0))

  test("two who ask while it is on its way get the same answer", async () => {
    const [one, two] = [reader(), reader({ anew: true })]
    requests[0]?.answer("a")
    expect(await Promise.all([one.ids, two.ids])).toEqual([["a"], ["a"]])
    expect(requests).toHaveLength(1)
  })

  test("one who asks right after gets the answer at hand, and later a new one", async () => {
    const one = reader()
    requests[0]?.answer("a")
    await one.ids
    expect(await reader().ids).toEqual(["a"])
    expect(requests).toHaveLength(1)
    vi.advanceTimersByTime(1_000)
    const late = reader()
    requests[1]?.answer("b")
    expect(await late.ids).toEqual(["b"])
  })

  test("one who asks for it anew does not get the answer at hand", async () => {
    const one = reader()
    requests[0]?.answer("a")
    await one.ids
    const anew = reader({ anew: true })
    requests[1]?.answer("b")
    expect(await anew.ids).toEqual(["b"])
  })

  test("nobody is handed what was read before a decision", async () => {
    const shown = reader()
    requests[0]?.answer("a", "b")
    await shown.ids
    forgetQueue()
    const waits = reader()
    // The gate made this one before it took the next decision.
    requests[1]?.answer("b")
    forgetQueue()
    await later()
    requests[2]?.answer("c")
    expect(await waits.ids).toEqual(["c"])
    expect(requests).toHaveLength(3)
  })

  test("a request is stopped only once nobody waits for it", async () => {
    const [one, two] = [reader(), reader()]
    one.leave()
    await later()
    expect(requests[0]?.signal.aborted).toBe(false)
    two.leave()
    await later()
    expect(requests[0]?.signal.aborted).toBe(true)
  })

  test("one who leaves and asks again at once stays with the same request", async () => {
    reader().leave()
    const again = reader()
    await later()
    requests[0]?.answer("a")
    expect(await again.ids).toEqual(["a"])
    expect(requests).toHaveLength(1)
  })

  test("an answer that nobody shows any more is not kept", async () => {
    const one = reader()
    requests[0]?.answer("a")
    await one.ids
    one.leave()
    await later()
    void reader()
    expect(requests).toHaveLength(2)
  })

  test("a failure is told to everyone who waits, and to nobody after", async () => {
    const [one, two] = [reader(), reader()]
    requests[0]?.refuse()
    expect(await Promise.all([one.ids, two.ids])).toEqual([503, 503])
    const retry = reader()
    requests[1]?.answer("a")
    expect(await retry.ids).toEqual(["a"])
  })

  test("a request that got lost is given up for a new one, which everyone gets", async () => {
    const stuck = reader()
    vi.advanceTimersByTime(5_000)
    const fresh = reader()
    expect(requests[0]?.signal.aborted).toBe(true)
    requests[1]?.answer("a")
    expect(await Promise.all([stuck.ids, fresh.ids])).toEqual([["a"], ["a"]])
    expect(requests).toHaveLength(2)
  })

  test("one who is gone before asking asks for nothing", async () => {
    expect(await loadQueue(AbortSignal.abort())).toEqual({
      ok: false,
      status: "network",
    })
    expect(requests).toHaveLength(0)
  })
})
