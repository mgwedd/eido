// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  proposedMessage,
  proposeTodo,
  rejectionMessage,
  requestProposals,
  todoAsWritten,
} from "../lib/proposals"
import {
  needsConnectorReply,
  proposedTwo,
  rejectedReply,
} from "./fixtures/proposals"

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

  test("sends the mail connector the owner picked with the text", async () => {
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json(proposedTwo))
    )
    vi.stubGlobal("fetch", fetcher)
    await requestProposals("Email Sam", signal(), { connector: "proton-mail" })
    expect(fetcher.mock.calls[0]?.[1]?.body).toBe(
      '{"text":"Email Sam","connector":"proton-mail"}'
    )
  })

  test("sends the Apple calendar and list the owner picked under picks", async () => {
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json(proposedTwo))
    )
    vi.stubGlobal("fetch", fetcher)
    await requestProposals("Lunch with Cleo", signal(), {
      appleCalendar: "cal-work",
      appleReminderList: "list-tasks",
    })
    expect(fetcher.mock.calls[0]?.[1]?.body).toBe(
      '{"text":"Lunch with Cleo","picks":{"appleCalendar":"cal-work","appleReminderList":"list-tasks"}}'
    )
  })

  test("a reply asking for a mail connector is an answer, with its choices", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(Response.json(needsConnectorReply))
    )
    expect(await requestProposals("Email Sam", signal())).toEqual({
      status: "answered",
      response: needsConnectorReply,
    })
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
    ["the local model gave no answer", "busy", 503, "model_down"],
    ["this hour's requests are used up", "rate_limited", 429, "limited"],
    ["the change may have been made", "unconfirmed", 503, "unconfirmed"],
  ])("tells when %s", async (_, code, status, result) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          Response.json({ error: { code, message: "no" } }, { status })
        )
      )
    )
    expect(await requestProposals("Call the plumber", signal())).toEqual({
      status: result,
    })
  })

  test.each([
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
  test("counts what became of the proposals, leaving out what there is none of", () => {
    const states = (
      ...all: ("executed" | "pending" | "failed" | "rejected")[]
    ) =>
      all.map((state, i) => ({
        intentId: `i-${String(i)}`,
        kind: "things.add_todo",
        tier: "auto" as const,
        state,
        activityHref: "/?open=done&intent=i",
      }))
    expect(proposedMessage(states("executed"))).toBe("1 done")
    expect(
      proposedMessage(states("pending", "executed", "pending", "failed"))
    ).toBe("1 done · 2 sent for your approval · 1 did not go through")
    expect(proposedMessage(states("rejected"))).toBe("1 not allowed")
  })
})

describe("todoAsWritten", () => {
  test("the first line is the title and the rest are the notes", () => {
    expect(
      todoAsWritten("  Call the plumber \n\nAsk about the boiler\n").args
    ).toEqual({ title: "Call the plumber", notes: "Ask about the boiler" })
  })

  test("a first line too long for a title is cut there and kept whole in the notes", () => {
    const long = "word ".repeat(150).trim()
    const { title, notes } = todoAsWritten(long).args
    expect(title).toHaveLength(500)
    expect(notes).toBe(long)
  })
})

describe("proposeTodo", () => {
  test.each([
    ["no network", () => Promise.reject(new TypeError("x")), "unreachable"],
    [
      "Tailscale's 502",
      () => Promise.resolve(new Response("", { status: 502 })),
      "unreachable",
    ],
    [
      "the gate down",
      () =>
        Promise.resolve(
          Response.json(
            { error: { code: "gate_unavailable", message: "x" } },
            { status: 503 }
          )
        ),
      "unreachable",
    ],
    [
      "the gate's answer lost",
      () =>
        Promise.resolve(
          Response.json(
            { error: { code: "unconfirmed", message: "x" } },
            { status: 503 }
          )
        ),
      "unconfirmed",
    ],
    [
      "an ended session",
      () => Promise.resolve(new Response("", { status: 401 })),
      "unauthenticated",
    ],
    [
      "a reply that is not the gate's",
      () => Promise.resolve(Response.json({ ok: true })),
      "error",
    ],
  ])("%s says so", async (_name, fetcher, status) => {
    vi.stubGlobal("fetch", fetcher)
    expect(await proposeTodo("Call the plumber", signal())).toEqual({ status })
  })
})

describe("rejectionMessage", () => {
  test("says when eido has no way to do it", () => {
    expect(rejectionMessage("no_writer")).toBe("Eido isn't set up to do this.")
  })

  test("words the ambiguous-connector reason", () => {
    expect(rejectionMessage("ambiguous_operation")).toBe(
      "Eido couldn't tell which mail connector to use for this email."
    )
  })

  test.each([undefined, "policy_denied"])("has none for %s", (reason) => {
    expect(rejectionMessage(reason)).toBeNull()
  })
})
