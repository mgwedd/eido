import { afterEach, describe, expect, test, vi } from "vitest"
import {
  loadNotRun,
  needsOwner,
  notRunSummary,
  queueBanner,
  requestResolve,
  requestRetry,
  retryUrl,
  settleResult,
} from "../lib/exec-outcome"
import {
  FAILED_ID,
  REFUSED_ID,
  failedRow,
  refusedRow,
  unknownRow,
} from "./fixtures/exec-outcome"

afterEach(() => vi.unstubAllGlobals())

describe("loadNotRun", () => {
  const answer = (response: Response | Error) =>
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() =>
        response instanceof Error
          ? Promise.reject(response)
          : Promise.resolve(response)
      )
    )
  const signal = () => new AbortController().signal

  test("reads the gate's list route without caching and returns its items", async () => {
    answer(Response.json({ items: [refusedRow, unknownRow] }))
    expect(await loadNotRun(signal())).toEqual({
      status: "ready",
      items: [refusedRow, unknownRow],
    })
    const [url, init] = vi.mocked(fetch).mock.calls[0] ?? []
    expect(url).toBe("/api/gate/executions/not-run")
    expect(init).toMatchObject({ cache: "no-store" })
  })

  test("a 401 means signed out", async () => {
    answer(new Response(null, { status: 401 }))
    expect(await loadNotRun(signal())).toEqual({ status: "unauthenticated" })
  })

  test("a network failure is offline and a 500 is an error", async () => {
    answer(new TypeError("network"))
    expect(await loadNotRun(signal())).toEqual({ status: "offline" })
    answer(new Response(null, { status: 500 }))
    expect(await loadNotRun(signal())).toEqual({ status: "error" })
  })

  test("a body the schema refuses is an error, not a list", async () => {
    answer(Response.json({ items: [{ ...refusedRow, outcome: "executed" }] }))
    expect(await loadNotRun(signal())).toEqual({ status: "error" })
  })
})

describe("queueBanner", () => {
  test("says what happened for each outcome that did not complete", () => {
    expect(queueBanner("refused", "things.add_todo")?.text).toBe(
      "Approved, but the gate refused it. Nothing was sent."
    )
    expect(queueBanner("failed", "things.add_todo")?.text).toBe(
      "Approved, but it did not go through."
    )
    expect(queueBanner("unknown", "things.add_todo")?.text).toBe(
      "Approved, but Eido can't tell whether it went through."
    )
  })

  test("an email that may have gone sends the owner to Sent", () => {
    expect(queueBanner("unknown", "email.send")?.text).toBe(
      "Approved, but Eido can't tell whether the email was sent. Look in Sent before you try again."
    )
    expect(queueBanner("failed", "email.send")?.text).toBe(
      "Approved, but it did not go through."
    )
  })

  test("is silent when the write ran or the reply carries no execution", () => {
    expect(queueBanner("executed", "email.send")).toBeNull()
    expect(queueBanner("running", "email.sort")).toBeNull()
    expect(queueBanner(undefined, "email.send")).toBeNull()
  })
})

describe("requestRetry", () => {
  const answer = (response: Response | Error) =>
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() =>
        response instanceof Error
          ? Promise.reject(response)
          : Promise.resolve(response)
      )
    )

  test("POSTs an empty JSON body to the intent's retry route", async () => {
    answer(Response.json({ id: REFUSED_ID, execution: "executed" }))
    await requestRetry(REFUSED_ID)
    const [url, init] = vi.mocked(fetch).mock.calls[0] ?? []
    expect(url).toBe(`/api/gate/executions/${REFUSED_ID}/retry`)
    expect(url).toBe(retryUrl(REFUSED_ID))
    expect(init).toMatchObject({ method: "POST", body: "{}" })
  })

  test.each(["executed", "refused", "failed", "unknown"] as const)(
    "a 200 for the intent answers with %s",
    async (execution) => {
      answer(Response.json({ id: REFUSED_ID, execution }))
      expect(await requestRetry(REFUSED_ID)).toEqual({
        status: "answered",
        execution,
      })
    }
  )

  test("a 401 means signed out", async () => {
    answer(new Response(null, { status: 401 }))
    expect(await requestRetry(REFUSED_ID)).toEqual({
      status: "unauthenticated",
    })
  })

  test("a 409 means it is no longer waiting to run", async () => {
    answer(Response.json({ error: "already_decided" }, { status: 409 }))
    expect(await requestRetry(REFUSED_ID)).toEqual({
      status: "failed",
      reason: "not_retryable",
    })
  })

  test("a 409 tier_changed means the permissions now ask first", async () => {
    answer(
      Response.json(
        { code: "tier_changed", message: "synthetic" },
        { status: 409 }
      )
    )
    expect(await requestRetry(REFUSED_ID)).toEqual({
      status: "failed",
      reason: "asks_now",
    })
  })

  test.each([400, 404, 500, 503])("a %i is an error", async (status) => {
    answer(new Response(null, { status }))
    expect(await requestRetry(REFUSED_ID)).toEqual({
      status: "failed",
      reason: "error",
    })
  })

  test("a network failure is unreachable, any other throw an error", async () => {
    answer(new TypeError("network"))
    expect(await requestRetry(REFUSED_ID)).toEqual({
      status: "failed",
      reason: "unreachable",
    })
    answer(new Error("boom"))
    expect(await requestRetry(REFUSED_ID)).toEqual({
      status: "failed",
      reason: "error",
    })
  })

  test("a reply for another intent, a bad outcome or a non-JSON body is an error", async () => {
    for (const reply of [
      Response.json({ id: FAILED_ID, execution: "executed" }),
      Response.json({ id: REFUSED_ID, execution: "maybe" }),
      new Response("not json", { status: 200 }),
    ]) {
      answer(reply)
      expect(await requestRetry(REFUSED_ID)).toEqual({
        status: "failed",
        reason: "error",
      })
    }
  })
})

describe("settling an unknown outcome", () => {
  const answer = (response: Response | Error) => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      response instanceof Error
        ? Promise.reject(response)
        : Promise.resolve(response)
    )
    vi.stubGlobal("fetch", fetchMock)
    return fetchMock
  }

  test("POSTs the owner's answer to the intent's resolve route", async () => {
    const fetchMock = answer(Response.json({ id: REFUSED_ID, state: "failed" }))
    expect(await requestResolve(REFUSED_ID, false)).toEqual({ status: "saved" })
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe(`/api/gate/executions/${REFUSED_ID}/resolve`)
    expect(init).toMatchObject({ method: "POST", body: '{"happened":false}' })
  })

  test("tells a refusal, a sign-out and a lost reply apart", async () => {
    for (const [reply, status] of [
      [new Response(null, { status: 401 }), "unauthenticated"],
      [new Response(null, { status: 409 }), "not_unknown"],
      [new Response(null, { status: 500 }), "lost"],
      [new Response("not json"), "lost"],
      [Response.json({ id: "another", state: "failed" }), "lost"],
      [new TypeError("network"), "lost"],
    ] as const) {
      answer(reply)
      expect(await requestResolve(REFUSED_ID, true)).toEqual({ status })
    }
  })

  test("after a lost reply, the list decides whether the answer was saved", () => {
    expect(settleResult("lost", true, false)).toEqual({
      settled: true,
      notice: "That one is settled now.",
    })
    expect(settleResult("lost", true, true)).toEqual({
      settled: false,
      reason: "not_saved",
    })
    expect(settleResult("lost", true, null)).toEqual({
      settled: false,
      reason: "unseen",
    })
    expect(settleResult("not_unknown", true, true)).toEqual({
      settled: false,
      reason: "not_unknown",
    })
  })

  test("a saved answer says which, whatever the list shows", () => {
    expect(settleResult("saved", true, null)).toEqual({
      settled: true,
      notice: "Saved as done.",
    })
    expect(settleResult("saved", false, false)).toEqual({
      settled: true,
      notice: "Saved as not done. Ask for it again if you still want it.",
    })
  })
})

describe("needsOwner", () => {
  const ids = (now: string) =>
    needsOwner(
      [
        refusedRow,
        failedRow,
        unknownRow,
        { ...unknownRow, id: "closed", code: "changed_during_execution" },
      ],
      new Date(now)
    ).map((item) => item.id)

  test("within a week, everything that did not go through", () => {
    expect(ids("2026-10-24T09:00:00.000Z")).toEqual([
      REFUSED_ID,
      FAILED_ID,
      unknownRow.id,
      "closed",
    ])
  })

  test("after a week, only what the owner can still answer", () => {
    expect(ids("2026-11-20T09:00:00.000Z")).toEqual([unknownRow.id])
  })
})

describe("notRunSummary", () => {
  test.each([
    [
      "one that failed",
      [failedRow],
      "1 change did not go through",
      "See why, and what to do",
    ],
    [
      "several",
      [failedRow, refusedRow],
      "2 changes did not go through",
      "See why, and what to do",
    ],
    [
      "one whose outcome is unknown",
      [unknownRow],
      "1 change may not have gone through",
      "Say whether it happened",
    ],
    [
      "a mix",
      [failedRow, refusedRow, unknownRow],
      "3 changes did not go through",
      "See why. 1 needs your answer",
    ],
  ])("%s", (_, items, title, detail) => {
    expect(notRunSummary(items)).toEqual({ title, detail })
  })
})
