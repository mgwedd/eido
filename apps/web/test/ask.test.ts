// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  actionableFollowUps,
  answerParts,
  computedFigures,
  flaggedSources,
  isChatReply,
  loadAnswer,
  sourceCountLabel,
  submitFollowUp,
} from "../lib/ask"
import { answered, chatReply, noMatch, refused } from "./fixtures/ask"

afterEach(() => vi.unstubAllGlobals())
const signal = () => new AbortController().signal

describe("Ask HTTP client", () => {
  test("posts a trimmed question to core and validates its response", async () => {
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json(answered))
    )
    vi.stubGlobal("fetch", fetcher)
    expect(await loadAnswer("  Find the invoice  ", signal())).toEqual({
      status: "ready",
      value: answered,
    })
    expect(fetcher.mock.calls[0]).toMatchObject([
      "/api/core/ask",
      {
        method: "POST",
        cache: "no-store",
        body: '{"question":"Find the invoice"}',
      },
    ])
    const headers = new Headers(
      (fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].headers
    )
    expect(headers.get("content-type")).toBe("application/json")
    // A caller that does not want the text as it is written gets the plain JSON answer.
    expect(headers.get("accept")).toBeNull()
  })
  test("a bound thread's question names its conversation; the Main thread's does not", async () => {
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json(answered))
    )
    vi.stubGlobal("fetch", fetcher)
    await loadAnswer("Find the invoice", signal(), undefined, "conv-rental")
    await loadAnswer("Find the invoice", signal(), undefined, "ask")
    const bodies = fetcher.mock.calls.map(
      (call) => (call[1] as RequestInit).body
    )
    expect(bodies).toEqual([
      '{"question":"Find the invoice","conversationId":"conv-rental"}',
      '{"question":"Find the invoice"}',
    ])
  })
  test("says that a question was typed only when it was", async () => {
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json(answered))
    )
    vi.stubGlobal("fetch", fetcher)
    const ask = (typed?: boolean) =>
      loadAnswer("I like tea", signal(), undefined, undefined, undefined, typed)
    await ask(true)
    await ask(false)
    await ask()
    expect(fetcher.mock.calls.map((call) => call[1]?.body)).toEqual([
      '{"question":"I like tea","typed":true}',
      '{"question":"I like tea"}',
      '{"question":"I like tea"}',
    ])
  })
  test("asks for an event stream when it wants the text as it is written, and returns the checked final answer", async () => {
    const encoder = new TextEncoder()
    const events = [
      `event: delta\ndata: ${JSON.stringify({ text: "The invoice " })}\n\n`,
      `event: delta\ndata: ${JSON.stringify({ text: "was paid." })}\n\n`,
      `event: final\ndata: ${JSON.stringify(answered)}\n\n`,
    ]
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(encoder.encode(events.join("")), {
          headers: { "content-type": "text/event-stream" },
        })
      )
    )
    vi.stubGlobal("fetch", fetcher)
    const heard: string[] = []
    expect(
      await loadAnswer("Find the invoice", signal(), {
        onText: (delta) => void heard.push(delta),
      })
    ).toEqual({ status: "ready", value: answered })
    expect(heard).toEqual(["The invoice ", "was paid."])
    const headers = new Headers(fetcher.mock.calls[0]?.[1]?.headers)
    expect(headers.get("content-type")).toBe("application/json")
    expect(headers.get("accept")).toBe("text/event-stream")
  })
  test("a stream that fails partway is an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() =>
        Promise.resolve(
          new Response(
            `event: delta\ndata: ${JSON.stringify({ text: "The inv" })}\n\n`,
            { headers: { "content-type": "text/event-stream" } }
          )
        )
      )
    )
    const heard: string[] = []
    expect(
      await loadAnswer("Find the invoice", signal(), {
        onText: (delta) => void heard.push(delta),
      })
    ).toEqual({ status: "error", reason: "network" })
    expect(heard).toEqual(["The inv"])
  })
  test("a JSON answer to a streaming request is read as before", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() => Promise.resolve(Response.json(answered)))
    )
    const heard: string[] = []
    expect(
      await loadAnswer("Find the invoice", signal(), {
        onText: (delta) => void heard.push(delta),
      })
    ).toEqual({ status: "ready", value: answered })
    expect(heard).toEqual([])
  })
  test.each(["", " ", "x".repeat(2001)])(
    "rejects an invalid question without a request",
    async (question) => {
      const fetcher = vi.fn<typeof fetch>()
      vi.stubGlobal("fetch", fetcher)
      expect(await loadAnswer(question, signal())).toEqual({
        status: "error",
        reason: "other",
      })
      expect(fetcher).not.toHaveBeenCalled()
    }
  )
  test.each<[string, () => Promise<Response>]>([
    [
      "busy",
      () =>
        Promise.resolve(
          Response.json(
            {
              error: {
                code: "busy",
                message: "ask is temporarily unavailable",
              },
            },
            { status: 503 }
          )
        ),
    ],
    [
      "unauthenticated",
      () => Promise.resolve(new Response("", { status: 401 })),
    ],
    ["other", () => Promise.resolve(new Response(null, { status: 502 }))],
    ["other", () => Promise.resolve(Response.json({ answer: "invented" }))],
    ["other", () => Promise.resolve(new Response("not json"))],
    ["network", () => Promise.reject(new TypeError("Load failed"))],
  ])("a failure says why: %s", async (reason, fetcher) => {
    vi.stubGlobal("fetch", fetcher)
    expect(await loadAnswer("Find invoices", signal())).toEqual({
      status: "error",
      reason,
    })
  })
})

describe("follow-up proposal handoff", () => {
  const intent = {
    kind: "email.archive",
    connector: "gmail",
    args: { messageIds: ["gm-invoice"] },
  }
  test.each([
    ["approval", "pending", "waiting"],
    ["auto", "executed", "done"],
  ])(
    "uses the returned %s tier for the card it opens",
    async (tier, state, opens) => {
      const fetcher = vi.fn<typeof fetch>(() =>
        Promise.resolve(
          Response.json({ id: "proposal-1", tier, state }, { status: 201 })
        )
      )
      vi.stubGlobal("fetch", fetcher)
      expect(await submitFollowUp(intent, signal())).toEqual({
        status: "proposed",
        opens,
      })
      expect(fetcher.mock.calls).toMatchObject([
        [
          "/api/core/intents",
          {
            method: "POST",
            body: '{"intent":{"kind":"email.archive","connector":"gmail","args":{"messageIds":["gm-invoice"]}},"origin":"reactive"}',
          },
        ],
      ])
    }
  )
  test("invalid intents never reach HTTP", async () => {
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetcher)
    expect(
      await submitFollowUp(
        { kind: "email.archive", args: { messageIds: [] } },
        signal()
      )
    ).toEqual({ status: "error" })
    expect(fetcher).not.toHaveBeenCalled()
  })
  test.each([
    () => Promise.resolve(new Response(null, { status: 403 })),
    () =>
      Promise.resolve(
        Response.json({ id: "p", tier: "forbidden", state: "rejected" })
      ),
    () => Promise.resolve(Response.json({ tier: "auto" })),
    () => Promise.resolve(new Response("not json")),
    () => Promise.reject(new TypeError("network")),
  ])(
    "does not claim a proposal on rejection or an unconfirmed response",
    async (fetcher) => {
      vi.stubGlobal("fetch", fetcher)
      expect(await submitFollowUp(intent, signal())).toEqual({
        status: "error",
      })
    }
  )
})

test("only metadata-backed citations become labels; unknown tags and HTML stay text", () => {
  expect(
    answerParts({
      ...answered,
      answer: "Paid [M1], unknown [M9]. <script>alert(1)</script>",
    })
  ).toEqual([
    { text: "Paid " },
    { text: "[M1]", tag: "M1" },
    { text: ", unknown " },
    { text: "[M9]" },
    { text: ". <script>alert(1)</script>" },
  ])
})
test("computed figures require a matching stable reference, never numbers in prose", () => {
  expect(
    computedFigures({
      ...answered,
      answer: "99 messages",
      figures: [
        { key: "matched", value: 99, location: "/coverage/matched" },
        { key: "searched", value: 1284, location: "/answer" },
        { key: "readInFull", value: 1, location: "/coverage/readInFull" },
      ],
    })
  ).toEqual([{ key: "readInFull", value: 1, location: "/coverage/readInFull" }])
})
test("a source counts as flagged once, for hidden instructions, for phishing signals or for both", () => {
  const [mail] = answered.citations
  if (mail === undefined) throw new Error("the fixture has no citation")
  const citations = [
    mail,
    {
      ...mail,
      tag: "M2",
      documentId: "b".repeat(64),
      injectionSuspected: true,
    },
    { ...mail, tag: "M3", documentId: "c".repeat(64) },
    {
      ...mail,
      tag: "M4",
      documentId: "d".repeat(64),
      injectionSuspected: true,
    },
  ]
  const signals = new Map([
    ["c".repeat(64), 2],
    ["d".repeat(64), 1],
  ])
  expect(flaggedSources(citations, signals)).toBe(3)
  expect(flaggedSources([mail], signals)).toBe(0)
})

test("the source line counts in words", () => {
  expect(sourceCountLabel(1)).toBe("Used 1 source")
  expect(sourceCountLabel(1200)).toBe("Used 1,200 sources")
})

test("non-answer states suppress even schema-valid stale suggestions", () => {
  expect(
    actionableFollowUps({ ...noMatch, followUps: answered.followUps })
  ).toEqual([])
  expect(
    actionableFollowUps({ ...refused, followUps: answered.followUps })
  ).toEqual([])
  expect(actionableFollowUps(answered)).toEqual(answered.followUps)
})

test("only a chat route is a chat reply; search, a missing route and the rest are not", () => {
  expect(isChatReply(chatReply)).toBe(true)
  expect(isChatReply(answered)).toBe(false)
  expect(isChatReply({ ...answered, route: "search" })).toBe(false)
  expect(isChatReply({ ...answered, route: "read" })).toBe(false)
})
