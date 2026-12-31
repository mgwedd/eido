import { afterEach, expect, test, vi } from "vitest"
import { checkDropped } from "../lib/ask-dropped"

const ASKED_AT = Date.parse("2030-01-01T10:00:00.000Z")
const MINUTE = 60_000

afterEach(() => {
  vi.unstubAllGlobals()
})

const turn = (role: string, text: string, at = "2030-01-01T10:00:01.000Z") => ({
  id: `${role}-${text}`,
  role,
  text,
  at,
  sources: [],
  digested: false,
})

async function check(turns: unknown[] | Response, waited = MINUTE) {
  const fetcher = vi.fn<typeof fetch>(() =>
    Promise.resolve(
      turns instanceof Response
        ? turns
        : Response.json({
            id: "thread-1",
            conversationId: "thread-1",
            turns,
            digest: null,
          })
    )
  )
  vi.stubGlobal("fetch", fetcher)
  const found = await checkDropped(
    { question: "Find invoice", askedAt: ASKED_AT },
    "thread-1",
    new AbortController().signal,
    ASKED_AT + waited
  )
  expect(fetcher.mock.calls[0]?.[0]).toBe("/api/core/conversations/thread-1")
  return found
}

test("returns the stored thread once the question has its answer", async () => {
  expect(
    await check([
      turn("user", "Find invoice"),
      turn("assistant", "It was paid."),
    ])
  ).toEqual({
    status: "answered",
    turns: [
      {
        id: "user-Find invoice",
        role: "user",
        text: "Find invoice",
        cites: false,
      },
      {
        id: "assistant-It was paid.",
        role: "assistant",
        text: "It was paid.",
        cites: false,
      },
    ],
  })
})

test("a stored question with no answer is being worked on, for five minutes", async () => {
  const turns = [turn("user", "Find invoice")]
  expect(await check(turns, 5 * MINUTE)).toEqual({ status: "working" })
  expect(await check(turns, 5 * MINUTE + 1)).toEqual({ status: "unanswered" })
})

test("another question's answer is not taken for this one's", async () => {
  expect(
    await check([
      turn("user", "Find invoice"),
      turn("user", "Different question"),
      turn("assistant", "Something else."),
    ])
  ).toEqual({ status: "working" })
})

test("the same words asked earlier are another question; a slow clock on the Mac is not", async () => {
  const askedAt = (at: string) =>
    check([turn("user", "Find invoice", at), turn("assistant", "It was paid.")])
  expect(await askedAt("2030-01-01T09:58:59.000Z")).toEqual({
    status: "missing",
  })
  expect((await askedAt("2030-01-01T09:59:30.000Z")).status).toBe("answered")
})

test("a thread core has never stored lacks the question; a failed read says nothing about it", async () => {
  expect(await check(new Response(null, { status: 404 }))).toEqual({
    status: "missing",
  })
  expect(await check(new Response(null, { status: 502 }))).toEqual({
    status: "unreachable",
  })
})
