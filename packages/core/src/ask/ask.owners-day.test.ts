import type { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, test } from "vitest"
import { indexEvents, ingest, mail } from "../context/context.test-support"
import { plainContent } from "../inference/fence"
import { createInferenceQueue } from "../inference/queue"
import type { InferenceRequest } from "../inference/types"
import { openIndex } from "../index/schema"
import { ask } from "./ask"
import type { AskDeps, AskResult } from "./types"
import { voiceTurn } from "./voice"

// A question asked while the owner's day and the UTC day differ: what the model is told of now, of
// events and of earlier turns, and which mails its dates find.

const NEW_YORK = "America/New_York"
const HONOLULU = "Pacific/Honolulu"
/** 8:30 PM on Christmas Eve in New York, 3:30 PM in Honolulu, and the 25th in UTC. */
const EVENING = new Date("2026-12-25T01:30:00Z")

let db: DatabaseSync
beforeEach(() => {
  db = openIndex(":memory:")
})

/** A model that writes the date it is told into its plan, as a real one does for "today". */
function dated(route: "search" | "read"): {
  asked: (question: string, extra?: Partial<AskDeps>) => Promise<AskResult>
  prompts: (kind: string) => string[]
  /** The same turn with no routing, as a remote assistant's and a spoken one are. */
  unrouted: Omit<AskDeps, "routing">
} {
  const requests: InferenceRequest[] = []
  const text = (request: InferenceRequest | undefined): string =>
    plainContent(request?.messages[0]?.content ?? "", "B")
  const unrouted: Omit<AskDeps, "routing"> = {
    db,
    queue: createInferenceQueue({
      complete: (request) => {
        requests.push(request)
        const today = /Today is \w+, ([\d-]+)\./.exec(text(request))?.[1]
        const plan = { terms: ["parcel"], after: today, wants: "find" }
        return Promise.resolve({
          text:
            request.kind === "ask.route" && route === "read"
              ? JSON.stringify({ route, area: "calendar" })
              : today !== undefined
                ? JSON.stringify(
                    request.kind === "ask.route" ? { route, ...plan } : plan
                  )
                : "Here it is [M1].",
          estimatedPromptTokens: 1,
          reportedPromptTokens: 1,
          truncationSuspected: false,
          finishReason: "stop" as const,
        })
      },
    }),
    budgetTokens: 3000,
    now: () => EVENING,
    timezone: NEW_YORK,
  }
  return {
    asked: (question, extra) =>
      ask(question, { ...unrouted, routing: {}, ...extra }),
    prompts: (kind) =>
      requests.filter((request) => request.kind === kind).map(text),
    unrouted,
  }
}

const parcels = (...dates: string[]): void => {
  ingest(
    db,
    dates.map((date) =>
      mail({ id: date, date, subject: "Parcel", body: "The parcel is here." })
    )
  )
}

const QUESTION = "Which parcel mail came in today?"

describe("the owner's day in a search", () => {
  test("in the evening, today is the owner's day and holds its mail from midnight on", async () => {
    // Late on the 23rd, 3 PM and 8:15 PM on the 24th.
    parcels(
      "2026-12-24T04:30:00.000Z",
      "2026-12-24T20:00:00.000Z",
      "2026-12-25T01:15:00.000Z"
    )
    const model = dated("search")
    const result = await model.asked(QUESTION)
    expect(result.coverage.matched).toBe(2)
    expect(model.prompts("ask.route")).toEqual([
      `Today is Thursday, 2026-12-24.\nMessage: ${QUESTION}`,
    ])
    const [answer = ""] = model.prompts("ask.answer")
    expect(answer).toContain("| Thu, Dec 24, 2026, 3:00 PM | Parcel")
    expect(answer).toContain("| Thu, Dec 24, 2026, 8:15 PM | Parcel")
    expect(answer).not.toContain("2026-12-25T")
  })

  test("the plan step, a remote assistant's question and a spoken one get the same day", async () => {
    parcels("2026-12-24T20:00:00.000Z")
    const plain = dated("search")
    const { unrouted } = plain
    expect((await ask(QUESTION, unrouted)).coverage.matched).toBe(1)
    const remote = await ask(QUESTION, { ...unrouted, fenceQuestion: true })
    expect(remote.coverage.matched).toBe(1)
    const planned = plain.prompts("ask.plan")
    expect(planned).toHaveLength(2)
    for (const prompt of planned)
      expect(prompt).toMatch(/^Today is Thursday, 2026-12-24\.\n/)
    // The plan step can be a model outside the Mac: it learns the date, not where the owner is.
    expect(planned.join()).not.toContain(NEW_YORK)

    const spoken = dated("search")
    const turn = await voiceTurn(
      QUESTION,
      { role: "owner", readOnly: true },
      spoken.unrouted
    )
    expect(turn.status).toBe("answered")
    expect(spoken.prompts("voice.turn")[0]).toMatch(
      /^Today is Thursday, 2026-12-24\.\n/
    )
  })

  test("the zone is read for each question, so a move between two of them counts", async () => {
    // 11 PM on the 24th in New York is 6 PM there; the next one is 11 PM in Honolulu.
    parcels("2026-12-25T04:00:00.000Z", "2026-12-25T09:00:00.000Z")
    const now = () => new Date("2026-12-25T09:30:00Z")
    const model = dated("search")
    const away = await model.asked(QUESTION, { now })
    const home = await model.asked(QUESTION, { now, timezone: HONOLULU })
    expect(model.prompts("ask.route").map((p) => p.split("\n")[0])).toEqual([
      "Today is Friday, 2026-12-25.",
      "Today is Thursday, 2026-12-24.",
    ])
    expect(away.coverage.matched).toBe(1)
    expect(home.coverage.matched).toBe(2)
  })

  test("earlier turns carry the owner's time", async () => {
    parcels("2026-12-24T20:00:00.000Z")
    const turns = [
      {
        id: "t1",
        role: "user" as const,
        text: "Hello",
        at: "2026-12-25T01:20:00.000Z",
        sources: [],
      },
      {
        id: "t2",
        role: "assistant" as const,
        text: "Hello.",
        at: "2026-12-25T01:20:05.000Z",
        sources: [],
      },
    ]
    const model = dated("search")
    await model.asked(QUESTION, {
      conversation: () => turns,
      routing: { history: () => ({ turns }) },
    })
    for (const kind of ["ask.route", "ask.answer"]) {
      const [prompt = ""] = model.prompts(kind)
      expect(prompt).toContain("[user Thu, Dec 24, 2026, 8:20 PM] Hello")
      expect(prompt).toContain("[assistant Thu, Dec 24, 2026, 8:20 PM]\n")
    }
  })
})

describe("the owner's day in a calendar read", () => {
  test("an event is given on the owner's clock, beside the time it is now", async () => {
    indexEvents(db, [
      {
        uid: "e1",
        title: "Dentist",
        start: "2026-12-25T02:00:00Z",
        end: "2026-12-25T03:00:00Z",
      },
    ])
    const model = dated("read")
    const result = await model.asked("When is the dentist?")
    expect(result.route).toBe("read")
    const [prompt = ""] = model.prompts("ask.answer")
    expect(prompt).toContain(
      "\n- Dentist | Thu, Dec 24, 2026, 9:00 PM to 10:00 PM\n"
    )
    expect(prompt).toContain(
      "\n\nIt is now Thursday, December 24, 2026, 8:30 PM (America/New_York).\nQuestion: When is the dentist?"
    )
  })

  test("a search shows an all-day event as its day, not as the Mac's midnight", async () => {
    // Written by a Mac in Tokyo: as a moment, it began on the 23rd in New York.
    indexEvents(db, [
      {
        uid: "e1",
        title: "Parcel day",
        start: "2026-12-24T00:00:00+09:00",
        end: "2026-12-25T00:00:00+09:00",
        allDay: true,
      },
    ])
    const model = dated("search")
    expect((await model.asked(QUESTION)).coverage.matched).toBe(1)
    expect(model.prompts("ask.answer")[0]).toContain(
      "| Thu, Dec 24, 2026 | Parcel day"
    )
  })
})
