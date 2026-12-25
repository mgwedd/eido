import type { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, test } from "vitest"
import { indexEvents, indexTodos } from "../context/context.test-support"
import { nowLine } from "../context/owners-time"
import { PromptTooLargeError } from "../inference/errors"
import { plainContent } from "../inference/fence"
import type {
  InferenceRequest,
  InferenceResult,
  ModelClient,
} from "../inference/types"
import { openIndex } from "../index/schema"
import { FULL_PROMPT } from "./ask.test-support"
import { READ_SYSTEM, readArea, readTurn } from "./read"
import type { AreaRead } from "./read"

// The read route's area reads and answer step (#1295).

let db: DatabaseSync

beforeEach(() => {
  db = openIndex(":memory:")
})

const NOW = new Date("2030-06-01T00:00:00Z")
const CLOCK = nowLine(NOW, "Etc/UTC")

/** A model client that answers with `reply` (or rejects with it) and records each request. */
function fakeClient(reply: string | Error): {
  client: ModelClient
  requests: InferenceRequest[]
} {
  const requests: InferenceRequest[] = []
  return {
    requests,
    client: {
      complete: (req) => {
        requests.push(req)
        if (reply instanceof Error) return Promise.reject(reply)
        return Promise.resolve({
          text: reply,
          estimatedPromptTokens: 10,
          reportedPromptTokens: FULL_PROMPT,
          truncationSuspected: false,
          finishReason: "stop",
        } satisfies InferenceResult)
      },
    },
  }
}

const DENTIST: AreaRead = {
  area: "things",
  lines: ["- Book dentist appointment | due Mon, Jun 3, 2030"],
  matched: 1,
  searched: 3,
}

describe("readArea", () => {
  test("things lists the open to-dos that match, and counts every open to-do as searched", () => {
    indexTodos(db, [
      { id: "t1", title: "Book dentist appointment", due: "2030-06-03" },
      { id: "t2", title: "Renew passport" },
      { id: "t3", title: "Pay dentist bill", status: "completed" },
      { id: "t4", title: "Water plants" },
    ])
    expect(
      readArea(db, "things", "Open my dentist to-do", NOW, "Etc/UTC")
    ).toEqual({
      area: "things",
      lines: ["- Book dentist appointment | due Mon, Jun 3, 2030"],
      matched: 1,
      searched: 3,
    })
  })

  test("calendar lists the matching upcoming events, and counts every current event as searched", () => {
    indexEvents(db, [
      {
        uid: "e1",
        title: "Board review",
        start: "2030-06-02T09:00:00.000Z",
        end: "2030-06-02T10:00:00.000Z",
      },
      { uid: "e2", title: "Lunch", start: "2030-06-03T12:00:00.000Z" },
      {
        uid: "e3",
        title: "Offsite",
        start: "2030-06-05T00:00:00.000Z",
        allDay: true,
      },
    ])
    expect(
      readArea(db, "calendar", "Show me the board review", NOW, "Etc/UTC")
    ).toEqual({
      area: "calendar",
      lines: ["- Board review | Sun, Jun 2, 2030, 9:00 AM to 10:00 AM"],
      matched: 1,
      searched: 3,
    })
  })

  test("an all-day event is marked all-day", () => {
    indexEvents(db, [
      {
        uid: "e3",
        title: "Offsite",
        start: "2030-06-05T00:00:00.000Z",
        allDay: true,
      },
    ])
    expect(
      readArea(db, "calendar", "the offsite", NOW, "Etc/UTC")?.lines
    ).toEqual(["- Offsite | Wed, Jun 5, 2030 | all-day"])
  })

  test.each(["email", "files"] as const)(
    "%s has no area read: the search reads it",
    (area) => {
      expect(readArea(db, area, "Open the lease", NOW, "Etc/UTC")).toBeNull()
    }
  )
})

describe("readTurn", () => {
  test("answers from the fenced items with the counts filled in by code", async () => {
    const { client, requests } = fakeClient(
      "{matches} to-do matches: book the dentist by 3 June. {read} listed."
    )
    const result = await readTurn(
      "Open my dentist to-do",
      DENTIST,
      { budgetTokens: 3000, now: CLOCK },
      client
    )
    expect(result).toEqual({
      status: "answered",
      answer: "1 to-do matches: book the dentist by 3 June. 1 listed.",
      citations: [],
      coverage: {
        searched: 3,
        matched: 1,
        readInFull: 1,
        readPartially: 0,
        notRead: 0,
        label: "read 1 of 1 matching open to-dos",
      },
      facts: { matchCount: 1 },
      figures: [
        { key: "matched", value: 1, location: "/coverage/matched" },
        { key: "searched", value: 3, location: "/coverage/searched" },
        { key: "readInFull", value: 1, location: "/coverage/readInFull" },
      ],
      followUps: [],
      droppedTags: [],
      possiblyTruncated: false,
      route: "read",
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.kind).toBe("ask.answer")
    expect(requests[0]?.system).toBe(READ_SYSTEM)
    expect(requests[0]?.tools).toBeUndefined()
  })

  test("the item text reaches the model only inside a tool material block", async () => {
    const { client, requests } = fakeClient("Done.")
    await readTurn(
      "Open my dentist to-do",
      DENTIST,
      { budgetTokens: 3000, now: CLOCK },
      client
    )
    const content = requests[0]?.messages[0]?.content ?? ""
    const trusted =
      typeof content === "string"
        ? content
        : content.filter((p) => typeof p === "string").join("")
    expect(trusted).not.toContain("Book dentist appointment")
    expect(plainContent(content, "B")).toContain(
      '<material id="B" source="tool">\n- Book dentist appointment | due Mon, Jun 3, 2030'
    )
    expect(trusted).toContain("Question: Open my dentist to-do")
  })

  test("no match is answered by code with no model call", async () => {
    const { client, requests } = fakeClient("unused")
    const result = await readTurn(
      "Open my piano to-do",
      { area: "things", lines: [], matched: 0, searched: 2 },
      { budgetTokens: 3000, now: CLOCK },
      client
    )
    expect(requests).toEqual([])
    expect(result.status).toBe("no_match")
    expect(result.answer).toBe("No match found in 2 open to-dos.")
    expect(result.route).toBe("read")
  })

  test("an answer that claims something is absent is replaced by code", async () => {
    const { client } = fakeClient("That board review never happened.")
    const result = await readTurn(
      "Open the board review",
      {
        area: "calendar",
        lines: ["- Board review | a to b"],
        matched: 3,
        searched: 9,
      },
      { budgetTokens: 3000, now: CLOCK },
      client
    )
    expect(result.answer).toBe("No match found in the 1 calendar events read.")
    expect(result.coverage.notRead).toBe(2)
    expect(result.coverage.label).toBe("read 1 of 3 matching calendar events")
  })

  test("an invented citation tag is removed and reported", async () => {
    const { client } = fakeClient("Book the dentist [M4].")
    const result = await readTurn(
      "Open my dentist to-do",
      DENTIST,
      { budgetTokens: 3000, now: CLOCK },
      client
    )
    expect(result.answer).toBe("Book the dentist.")
    expect(result.droppedTags).toEqual(["M4"])
  })

  test("items over the ask budget are not sent; the turn refuses", async () => {
    const { client, requests } = fakeClient("unused")
    const result = await readTurn(
      "Open my dentist to-do",
      DENTIST,
      { budgetTokens: 20, charsPerToken: 3, now: CLOCK },
      client
    )
    expect(requests).toEqual([])
    expect(result.status).toBe("refused")
    expect(result.reason).toBe(
      "the items and the question do not fit the model's context"
    )
  })

  test("a prompt the model cannot fit refuses the turn", async () => {
    const { client } = fakeClient(new PromptTooLargeError(5000, 6000, 4096))
    const result = await readTurn(
      "Open my dentist to-do",
      DENTIST,
      { budgetTokens: 3000, now: CLOCK },
      client
    )
    expect(result.status).toBe("refused")
    expect(result.answer).toBe("")
  })

  test("a model that is unavailable fails the turn", async () => {
    const { client } = fakeClient(new Error("fetch failed"))
    await expect(
      readTurn(
        "Open my dentist to-do",
        DENTIST,
        { budgetTokens: 3000, now: CLOCK },
        client
      )
    ).rejects.toThrow("fetch failed")
  })
})
