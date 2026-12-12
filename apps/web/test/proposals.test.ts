// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from "vitest"
import { proposedMessage, requestProposals } from "../lib/proposals"
import { proposedTwo, rejectedReply } from "./fixtures/proposals"

afterEach(() => vi.unstubAllGlobals())
const signal = () => new AbortController().signal

describe("requestProposals", () => {
  test("posts the text to core's /proposals and returns the validated reply", async () => {
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json(proposedTwo))
    )
    vi.stubGlobal("fetch", fetcher)
    expect(await requestProposals("Call the plumber", signal())).toEqual({
      status: "answered",
      response: proposedTwo,
    })
    expect(fetcher.mock.calls[0]).toMatchObject([
      "/api/core/proposals",
      {
        method: "POST",
        cache: "no-store",
        body: '{"text":"Call the plumber"}',
      },
    ])
    expect(
      new Headers(
        (fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].headers
      ).get("content-type")
    ).toBe("application/json")
  })

  test("a rejected reply is still an answer, carrying core's reason", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json(rejectedReply)))
    expect(await requestProposals("Do the thing", signal())).toEqual({
      status: "answered",
      response: rejectedReply,
    })
  })

  test.each(["", "   ", "x".repeat(2001)])(
    "sends nothing for text core would refuse (%#)",
    async (text) => {
      const fetcher = vi.fn<typeof fetch>()
      vi.stubGlobal("fetch", fetcher)
      expect(await requestProposals(text, signal())).toEqual({
        status: "error",
      })
      expect(fetcher).not.toHaveBeenCalled()
    }
  )

  test.each([
    ["the connection fails", () => Promise.reject(new TypeError("network"))],
    [
      "the proxy answers 502",
      () => Promise.resolve(new Response(null, { status: 502 })),
    ],
    [
      "the proxy answers 504",
      () => Promise.resolve(new Response(null, { status: 504 })),
    ],
    [
      "core reports gate_unavailable",
      () =>
        Promise.resolve(
          Response.json(
            { error: { code: "gate_unavailable", message: "gate is down" } },
            { status: 503 }
          )
        ),
    ],
  ])("reports the gate as unreachable when %s", async (_name, fetcher) => {
    vi.stubGlobal("fetch", fetcher)
    expect(await requestProposals("Call the plumber", signal())).toEqual({
      status: "unreachable",
    })
  })

  test("a session that ended is reported as unauthenticated", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        Response.json(
          { error: { code: "unauthenticated", message: "sign in" } },
          { status: 401 }
        )
      )
    )
    expect(await requestProposals("Call the plumber", signal())).toEqual({
      status: "unauthenticated",
    })
  })

  test.each([
    [
      "the hourly limit (busy)",
      () =>
        Promise.resolve(
          Response.json(
            { error: { code: "busy", message: "limit" } },
            { status: 503 }
          )
        ),
    ],
    ["a bare 500", () => Promise.resolve(new Response(null, { status: 500 }))],
    [
      "a 200 that does not match the schema",
      () => Promise.resolve(Response.json({ status: "proposed" })),
    ],
    ["a 200 that is not JSON", () => Promise.resolve(new Response("nope"))],
  ])(
    "treats %s as a plain error, not an unreachable gate",
    async (_name, fetcher) => {
      vi.stubGlobal("fetch", fetcher)
      expect(await requestProposals("Call the plumber", signal())).toEqual({
        status: "error",
      })
    }
  )
})

describe("proposedMessage", () => {
  test.each([
    [1, "Proposed 1 action."],
    [2, "Proposed 2 actions."],
  ])("counts %i", (count, message) => {
    expect(proposedMessage(count)).toBe(message)
  })
})
