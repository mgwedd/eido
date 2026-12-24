import { afterEach, describe, expect, test, vi } from "vitest"
import {
  loadNotRun,
  notRunCopy,
  queueBanner,
  requestRetry,
  retryUrl,
} from "../lib/exec-outcome"
import {
  FAILED_ID,
  REFUSED_ID,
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
    expect(queueBanner("refused")?.text).toBe(
      "Approved, but the gate refused it. Nothing was sent."
    )
    expect(queueBanner("failed")?.text).toBe(
      "Approved, but it failed. Nothing was sent."
    )
    expect(queueBanner("unknown")?.text).toBe(
      "Approved, but Eido can't tell whether it went through."
    )
  })

  test("is silent when the write ran or the reply carries no execution", () => {
    expect(queueBanner("executed")).toBeNull()
    expect(queueBanner(undefined)).toBeNull()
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

describe("notRunCopy", () => {
  test("does not say the gate refused a write that was never started", () => {
    expect(notRunCopy("refused", "not_started")).toEqual({
      label: "Not run",
      text: "Approved, but it never ran. Nothing was sent.",
    })
    expect(notRunCopy("refused", "policy_changed")).toEqual({
      label: "Refused",
      text: "The gate refused it. Nothing was sent.",
    })
  })
})
