// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  MAIN_THREAD,
  activityDate,
  buildThreads,
  documentsLabel,
  loadThreads,
  loadTranscript,
  noMatchLabel,
  scopeLine,
  storedTurns,
  threadSubline,
  type Thread,
} from "../lib/ask-threads"
import { answered } from "./fixtures/ask"
import {
  archivedListed,
  mainListed,
  noMatchRental,
  rentalListed,
  storedConversation,
} from "./fixtures/ask-threads"

// Dates are shown in the owner's time zone; pin one so the expected days do not depend on the machine.
const machineZone = process.env.TZ
beforeEach(() => {
  process.env.TZ = "America/Los_Angeles"
})
afterEach(() => {
  vi.unstubAllGlobals()
  if (machineZone === undefined) delete process.env.TZ
  else process.env.TZ = machineZone
})
const signal = () => new AbortController().signal

const rental: Thread = {
  id: "conv-rental",
  name: "Rental taxes",
  scope: { collectionId: "col-rental", documentCount: 14 },
  archived: false,
  lastActivityAt: "2030-10-16T08:00:00Z",
}
const now = new Date("2030-12-16T10:00:00Z")

describe("thread list", () => {
  test("the Main thread comes first even when core lists it last or not at all", () => {
    expect(buildThreads([rentalListed, mainListed]).map((t) => t.id)).toEqual([
      "ask",
      "conv-rental",
    ])
    expect(buildThreads([rentalListed]).map((t) => t.id)).toEqual([
      "ask",
      "conv-rental",
    ])
    expect(buildThreads([])).toEqual([MAIN_THREAD])
  })
  test("Main keeps core's last activity, and is never bound or archived", () => {
    expect(buildThreads([mainListed])[0]).toEqual({
      id: "ask",
      name: "Main chat",
      scope: null,
      archived: false,
      lastActivityAt: "2030-10-20T08:00:00Z",
    })
  })
  test("a bound thread carries its collection, size and archived flag", () => {
    expect(buildThreads([rentalListed, archivedListed]).slice(1)).toEqual([
      rental,
      {
        id: "conv-old",
        name: "Old lease",
        scope: { collectionId: "col-old", documentCount: 1 },
        archived: true,
        lastActivityAt: "2029-03-02T08:00:00Z",
      },
    ])
  })
  test("an untitled thread is named, and a missing count reads as no documents", () => {
    const [, untitled] = buildThreads([
      { ...rentalListed, title: null, documentCount: null },
    ])
    expect(untitled?.name).toBe("Untitled chat")
    expect(untitled?.scope?.documentCount).toBe(0)
  })
  test("a thread over every document is unbound", () => {
    const [, free] = buildThreads([
      { ...rentalListed, collectionId: null, documentCount: null },
    ])
    expect(free?.scope).toBeNull()
  })
})

describe("labels", () => {
  test("documentsLabel pluralises and groups thousands", () => {
    expect([0, 1, 14, 1284].map(documentsLabel)).toEqual([
      "0 documents",
      "1 document",
      "14 documents",
      "1,284 documents",
    ])
  })
  test("activityDate drops the year only within the current year", () => {
    expect(activityDate("2030-10-16T08:00:00Z", now)).toBe("Oct 16")
    expect(activityDate("2029-03-02T08:00:00Z", now)).toBe("Mar 2, 2029")
    expect(activityDate("not a date", now)).toBeUndefined()
  })
  test("activityDate names the day in the owner's time zone, not UTC", () => {
    // 03:00 UTC on Oct 17 is 20:00 on Oct 16 in Los Angeles.
    expect(activityDate("2030-10-17T03:00:00Z", now)).toBe("Oct 16")
    // 03:00 UTC on Jan 1 2030 is still Dec 31 2029 in Los Angeles.
    expect(activityDate("2030-01-01T03:00:00Z", now)).toBe("Dec 31, 2029")
  })
  test("a thread's subline names its last use and, when bound, its reach", () => {
    expect(threadSubline(MAIN_THREAD, now)).toBe("")
    expect(
      threadSubline(
        { ...MAIN_THREAD, lastActivityAt: "2030-10-16T08:00:00Z" },
        now
      )
    ).toBe("Oct 16")
    expect(threadSubline(rental, now)).toBe("14 documents · Oct 16")
    expect(threadSubline({ ...rental, lastActivityAt: null }, now)).toBe(
      "14 documents"
    )
  })
  test("only a bound thread has a scope line", () => {
    expect(scopeLine(MAIN_THREAD)).toBeUndefined()
    expect(scopeLine(rental)).toBe("Searching Rental taxes · 14 documents")
  })
})

describe("scoped no-match", () => {
  test("names the question, the collection and its size", () => {
    expect(noMatchLabel(noMatchRental, "  Example Roofing ", rental)).toBe(
      'No match found for "Example Roofing" in Rental taxes (14 documents).'
    )
  })
  test("a long question is cut at 60 characters", () => {
    const long = "a".repeat(70)
    expect(noMatchLabel(noMatchRental, long, rental)).toBe(
      `No match found for "${"a".repeat(60)}…" in Rental taxes (14 documents).`
    )
  })
  test("the Main thread keeps core's wording", () => {
    expect(noMatchLabel(noMatchRental, "x", MAIN_THREAD)).toBeUndefined()
  })
  test("an answered result has no no-match sentence", () => {
    expect(noMatchLabel(answered, "x", rental)).toBeUndefined()
  })
  test("an empty collection keeps core's own wording", () => {
    const empty = {
      ...noMatchRental,
      coverage: { ...noMatchRental.coverage, searched: 0 },
    }
    expect(noMatchLabel(empty, "x", rental)).toBeUndefined()
  })
})

describe("loadThreads", () => {
  test("reads every page, and builds the list from all of them", async () => {
    const fetcher = vi.fn<typeof fetch>((input) =>
      Promise.resolve(
        Response.json(
          (input instanceof Request ? input.url : input.toString()).endsWith(
            "offset=0"
          )
            ? { conversations: [rentalListed], nextOffset: 100 }
            : { conversations: [archivedListed], nextOffset: null }
        )
      )
    )
    vi.stubGlobal("fetch", fetcher)
    const loaded = await loadThreads(signal())
    expect(
      loaded.status === "ready" && loaded.threads.map((t) => t.id)
    ).toEqual(["ask", "conv-rental", "conv-old"])
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
      "/api/core/conversations?limit=100&offset=0",
      "/api/core/conversations?limit=100&offset=100",
    ])
  })
  test("stops after five pages", async () => {
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json({ conversations: [], nextOffset: 7 }))
    )
    vi.stubGlobal("fetch", fetcher)
    await loadThreads(signal())
    expect(fetcher).toHaveBeenCalledTimes(5)
  })
  test.each([
    [
      "a core error",
      () => Promise.resolve(new Response(null, { status: 500 })),
    ],
    ["a network failure", () => Promise.reject(new TypeError("network"))],
    [
      "a body that is not a thread list",
      () => Promise.resolve(Response.json({ conversations: "nope" })),
    ],
  ])("%s is an error", async (_name, respond) => {
    vi.stubGlobal("fetch", respond)
    expect(await loadThreads(signal())).toEqual({ status: "error" })
  })
  test("a later page that fails fails the whole load", async () => {
    let call = 0
    vi.stubGlobal("fetch", () => {
      call += 1
      return Promise.resolve(
        call === 1
          ? Response.json({ conversations: [rentalListed], nextOffset: 100 })
          : new Response(null, { status: 500 })
      )
    })
    expect(await loadThreads(signal())).toEqual({ status: "error" })
  })
})

describe("stored transcript", () => {
  test("keeps the order and text of user and assistant turns and drops summaries", () => {
    const conversation = storedConversation("conv-rental", [
      ["user", "Which roof invoices did I pay?"],
      ["assistant", "Two, both in March."],
    ])
    const withSummary = {
      ...conversation,
      turns: [
        ...conversation.turns,
        {
          id: "cited",
          role: "assistant" as const,
          text: "In March.",
          at: "2030-10-16T08:00:00Z",
          sources: ["Gmail"],
          digested: false,
        },
        {
          id: "summary-1",
          role: "summary" as const,
          text: "digest",
          at: "2030-10-16T08:00:00Z",
          sources: [],
          digested: false,
        },
      ],
    }
    expect(storedTurns(withSummary)).toEqual([
      {
        id: "conv-rental-turn-1",
        role: "user",
        text: "Which roof invoices did I pay?",
        cites: false,
      },
      {
        id: "conv-rental-turn-2",
        role: "assistant",
        text: "Two, both in March.",
        cites: false,
      },
      { id: "cited", role: "assistant", text: "In March.", cites: true },
    ])
  })
  test("a thread core has nothing for is an empty transcript", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(null, { status: 404 }))
    )
    expect(await loadTranscript("conv-new", signal())).toEqual({
      status: "ready",
      turns: [],
    })
  })
  test("a stored conversation loads its turns", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        Response.json(storedConversation("conv-rental", [["user", "Hi"]]))
      )
    )
    expect(await loadTranscript("conv-rental", signal())).toEqual({
      status: "ready",
      turns: [
        { id: "conv-rental-turn-1", role: "user", text: "Hi", cites: false },
      ],
    })
  })
  test("a core error is an error, not an empty transcript", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(null, { status: 500 }))
    )
    expect(await loadTranscript("conv-rental", signal())).toEqual({
      status: "error",
    })
  })
})
