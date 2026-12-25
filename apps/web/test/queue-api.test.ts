import { afterEach, describe, expect, test, vi } from "vitest"
import { loadHistory, loadQueue, rejectIntent } from "../lib/queue/api"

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
