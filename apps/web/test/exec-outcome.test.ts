import { afterEach, describe, expect, test, vi } from "vitest"
import {
  notRunCandidates,
  notRunOutcome,
  queueBanner,
  requestRetry,
  retryUrl,
} from "../lib/exec-outcome"
import {
  DONE_ID,
  FAILED_ID,
  REFUSED_ID,
  UNKNOWN_ID,
  audit,
} from "./fixtures/exec-outcome"

afterEach(() => vi.unstubAllGlobals())

describe("notRunCandidates", () => {
  test("keeps an intent whose newest execution row is a refusal, with its code", () => {
    expect(
      notRunCandidates([audit(5, "execute.refused.policy_denied", REFUSED_ID)])
    ).toEqual([
      {
        id: REFUSED_ID,
        seq: 5,
        ts: "2026-10-18T09:04:12.000Z",
        code: "policy_denied",
      },
    ])
  })

  test("reads a failure, an unknown outcome and a hash mismatch as not run", () => {
    const found = notRunCandidates([
      audit(9, "execute.failed.connector_error", FAILED_ID),
      audit(8, "execute.outcome_unknown", UNKNOWN_ID),
      audit(7, "alert.hash_mismatch", REFUSED_ID),
    ])
    expect(found.map((c) => [c.id, c.code])).toEqual([
      [FAILED_ID, "connector_error"],
      [UNKNOWN_ID, "outcome_unknown"],
      [REFUSED_ID, "hash_mismatch"],
    ])
  })

  test("an intent whose newest execution row is a success is left out, even after an earlier refusal", () => {
    expect(
      notRunCandidates([
        audit(6, "execute", DONE_ID),
        audit(4, "execute.refused.policy_denied", DONE_ID),
      ])
    ).toEqual([])
  })

  test("a refusal after an earlier success is the intent's current word", () => {
    const found = notRunCandidates([
      audit(6, "execute.refused.policy_denied", DONE_ID),
      audit(4, "execute", DONE_ID),
    ])
    expect(found.map((c) => c.seq)).toEqual([6])
  })

  test("lists an intent once, by its newest row", () => {
    const found = notRunCandidates([
      audit(8, "execute.refused.second", REFUSED_ID),
      audit(3, "execute.refused.first", REFUSED_ID),
    ])
    expect(found.map((c) => c.code)).toEqual(["second"])
  })

  test("ignores undo rows, rows that name no intent and other actions", () => {
    expect(
      notRunCandidates([
        audit(5, "undo.refused.window_closed", REFUSED_ID),
        audit(4, "execute.refused.policy_denied", "credential-1"),
        audit(3, "intent.transition", REFUSED_ID),
      ])
    ).toEqual([])
  })
})

describe("notRunOutcome", () => {
  test.each([
    ["policy_denied", "approved", "refused"],
    ["connector_error", "failed", "failed"],
    ["outcome_unknown", "approved", "unknown"],
    ["outcome_unresolved", "failed", "unknown"],
    ["changed_during_execution", "approved", "unknown"],
  ] as const)("code %s in state %s is %s", (code, state, expected) => {
    expect(notRunOutcome({ code }, state)).toBe(expected)
  })

  test.each(["executed", "pending", "rejected", "undone", undefined])(
    "an intent in state %s is not an approved write that did not run",
    (state) => {
      expect(notRunOutcome({ code: "policy_denied" }, state)).toBeNull()
    }
  )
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
