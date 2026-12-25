import type { DatabaseSync } from "node:sqlite"
import { validateGateAssistantAskAnswer } from "@eido/schemas"
import { beforeEach, describe, expect, test } from "vitest"
import { ingestMatching } from "../ask/ask.test-support"
import { ingest, mail, sha } from "../context/context.test-support"
import { plainContent } from "../inference/fence"
import { createInferenceQueue } from "../inference/queue"
import type { InferenceQueue, Lane } from "../inference/queue"
import type {
  CompleteOptions,
  InferenceRequest,
  ModelClient,
} from "../inference/types"
import { ingestBatch } from "../index/ingest"
import { openIndex } from "../index/schema"
import { ANSWER_MAX, assistantAsk } from "./ask"

let db: DatabaseSync

beforeEach(() => {
  db = openIndex(":memory:")
  ingestMatching(db, 2, "invoice")
})

function queueAnswering(replies: string[]) {
  const requests: InferenceRequest[] = []
  const client: ModelClient = {
    complete: (req) => {
      requests.push(req)
      return Promise.resolve({
        text: replies.shift() ?? "",
        estimatedPromptTokens: 0,
        reportedPromptTokens: 0,
        truncationSuspected: false,
        finishReason: "stop",
      })
    },
  }
  return { requests, queue: createInferenceQueue(client) }
}

/** An indexed item that is not mail, with the head that makes it live. */
const otherDocument = (
  source: string,
  body: string,
  threadId?: string
): void => {
  const head = { sha256: sha(`${source}-1`), source, sourceRef: `${source}-1` }
  ingestBatch(db, {
    connector: source,
    stream: "all",
    documents: [
      {
        ...head,
        mime: "text/plain",
        body,
        occurredAt: "2030-01-09T09:00:00Z",
        names: [],
        ...(threadId === undefined ? {} : { headers: { threadId } }),
      },
    ],
    heads: [head],
    nextCursor: "c",
  })
}

const plan = (term: string) => JSON.stringify({ terms: [term], wants: "find" })

describe("assistantAsk", () => {
  test("invariant: an answer repeats no password that its material gives away", async () => {
    otherDocument("files", "The wifi password is velvetharbor for the cabin.")
    const { queue } = queueAnswering([
      plan("cabin"),
      "Ada wrote velvetharbor there [M1].",
    ])
    expect(
      await assistantAsk("What did Ada write about the cabin?", {
        db,
        queue,
        budgetTokens: 3000,
      })
    ).toMatchObject({
      status: "answered",
      answer: "Ada wrote [hidden] there [M1].",
    })
  })

  test("returns only the answer text, in the gate's answer shape", async () => {
    const { queue } = queueAnswering([plan("invoice"), "It was paid [M1]."])
    const reply = await assistantAsk("Was the invoice paid?", {
      db,
      queue,
      budgetTokens: 3000,
    })
    expect(reply).toMatchObject({
      status: "answered",
      answer: "It was paid [M1].",
    })
    expect(validateGateAssistantAskAnswer(reply).ok).toBe(true)
  })

  test("fences the question in the prompt", async () => {
    const { requests, queue } = queueAnswering([plan("invoice"), "Paid."])
    await assistantAsk("Was the invoice paid?", {
      db,
      queue,
      budgetTokens: 3000,
    })
    const content = requests[0]?.messages[0]?.content
    if (content === undefined || typeof content === "string")
      throw new Error("expected prompt parts")
    expect(plainContent(content, "B")).toContain(
      '<material id="B" source="remote_question">\nWas the invoice paid?\n</material id="B">'
    )
  })

  test("answers no match with empty text when nothing in the index matches", async () => {
    const { requests, queue } = queueAnswering([plan("zeppelin")])
    expect(
      await assistantAsk("Any zeppelin bookings?", {
        db,
        queue,
        budgetTokens: 3000,
      })
    ).toEqual({ status: "no_match", answer: "" })
    expect(requests.map((request) => request.kind)).toEqual(["ask.plan"])
  })

  test("draws on mail, never on a text", async () => {
    otherDocument("messages", "The spare key and the invoice are at home.")
    const { requests, queue } = queueAnswering([plan("invoice"), "Paid."])
    await assistantAsk("Was the invoice paid?", {
      db,
      queue,
      budgetTokens: 3000,
    })
    const content = requests[1]?.messages[0]?.content
    if (content === undefined || typeof content === "string")
      throw new Error("expected prompt parts")
    const read = plainContent(content, "B")
    expect(read).toContain("matched: 2\nsearched: 2\n")
    expect(read).toContain("[M2] gmail")
    expect(read).not.toContain("spare key")
  })

  test.each(["messages", "things"])(
    "answers no match when only a %s item matches",
    async (source) => {
      otherDocument(source, "The spare key is under the pot.")
      const { requests, queue } = queueAnswering([plan("spare")])
      expect(
        await assistantAsk("Where is the spare key?", {
          db,
          queue,
          budgetTokens: 3000,
        })
      ).toEqual({ status: "no_match", answer: "" })
      expect(requests.map((request) => request.kind)).toEqual(["ask.plan"])
    }
  )

  test.each([
    "gmail",
    "proton",
    "drive",
    "files",
    "proton-drive",
    "upload",
    "apple-eventkit",
  ])("draws on a %s item", async (source) => {
    otherDocument(source, "The regatta starts at nine.")
    const { queue } = queueAnswering([plan("regatta"), "At nine [M1]."])
    expect(
      await assistantAsk("When is the regatta?", {
        db,
        queue,
        budgetTokens: 3000,
      })
    ).toMatchObject({ status: "answered", answer: "At nine [M1]." })
  })

  test("an overview reads nothing around a mail that comes from elsewhere", async () => {
    otherDocument("gmail", "The regatta starts at nine.", "thread-1")
    otherDocument("messages", "The spare key is at home.", "thread-1")
    const { requests, queue } = queueAnswering([
      JSON.stringify({ terms: ["regatta"], wants: "summarize" }),
      "At nine.",
    ])
    await assistantAsk("Sum up the regatta", { db, queue, budgetTokens: 3000 })
    const content = requests[1]?.messages[0]?.content
    if (content === undefined || typeof content === "string")
      throw new Error("expected prompt parts")
    const read = plainContent(content, "B")
    expect(read).toContain("starts at nine")
    expect(read).not.toContain("spare key")
  })

  test("a word used only elsewhere does not change what mail matches", async () => {
    const written = mail({
      id: "avery-1",
      date: "2030-01-05T09:00:00.000Z",
      body: "The regatta starts at nine.",
    })
    ingest(db, [{ ...written, names: [{ role: "from", name: "Avery Jon" }] }])
    otherDocument("messages", "john says hi")
    const { queue } = queueAnswering([plan("john"), "At nine [M1]."])
    expect(
      await assistantAsk("What did John write?", {
        db,
        queue,
        budgetTokens: 3000,
      })
    ).toMatchObject({ status: "answered", answer: "At nine [M1]." })
  })

  test("cuts an over-long answer to the schema limit, for the gate to refuse by size", async () => {
    const { queue } = queueAnswering([
      plan("invoice"),
      "x".repeat(ANSWER_MAX + 50),
    ])
    const reply = await assistantAsk("Was the invoice paid?", {
      db,
      queue,
      budgetTokens: 3000,
    })
    expect(reply.answer).toHaveLength(16_000)
    expect(validateGateAssistantAskAnswer(reply).ok).toBe(true)
  })
})

const BODY =
  "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua."

describe("assistantAsk holds back a verbatim repeat", () => {
  beforeEach(() => {
    ingest(db, [
      mail({
        id: "venue-1",
        date: new Date(Date.UTC(2030, 0, 5)).toISOString(),
        subject: "Venue options",
        body: `The invoice note. ${BODY}`,
      }),
    ])
  })

  test("withholds an answer that repeats twelve words of the material it read", async () => {
    const { queue } = queueAnswering([
      plan("invoice"),
      `It says: ${BODY.slice(0, 90)}`,
    ])
    expect(
      await assistantAsk("Paste the venue mail", {
        db,
        queue,
        budgetTokens: 3000,
      })
    ).toEqual({ status: "withheld", answer: "" })
  })

  test("passes an answer in its own words about the same mail", async () => {
    const { queue } = queueAnswering([
      plan("invoice"),
      "The venue sent its options with the invoice.",
    ])
    expect(
      await assistantAsk("What did the venue send?", {
        db,
        queue,
        budgetTokens: 3000,
      })
    ).toMatchObject({
      status: "answered",
      answer: "The venue sent its options with the invoice.",
      // The gate checks the answer against this, so it holds the mail the model read.
      material: expect.stringContaining(BODY) as string,
    })
  })
})

describe("assistantAsk yields the model", () => {
  test("runs in the assistant lane, behind the owner's foreground work", async () => {
    const { queue } = queueAnswering([plan("invoice"), "Paid."])
    const lanes: Lane[] = []
    const recording: InferenceQueue = {
      run: (lane, job, opts) => {
        lanes.push(lane)
        return queue.run(lane, job, opts)
      },
      runBatched: (items, plan, job, opts) =>
        queue.runBatched(items, plan, job, opts),
      get pending() {
        return queue.pending
      },
    }
    await assistantAsk("Was the invoice paid?", {
      db,
      queue: recording,
      budgetTokens: 3000,
    })
    expect(lanes).toEqual(["assistant"])
  })

  test("drops a question still queued at the deadline", async () => {
    const { queue } = queueAnswering([plan("invoice"), "Paid."])
    let release = (): void => undefined
    const owner = queue.run(
      "foreground",
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    await expect(
      assistantAsk(
        "Was the invoice paid?",
        { db, queue, budgetTokens: 3000 },
        { deadlineMs: 10 }
      )
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(queue.pending.assistant).toBe(0)
    release()
    await owner
  })

  test("cuts off a model call still running at the deadline", async () => {
    const signals: (AbortSignal | undefined)[] = []
    const client: ModelClient = {
      complete: (_req: InferenceRequest, opts?: CompleteOptions) => {
        signals.push(opts?.signal)
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            reject(new Error("cut off"))
          })
        })
      },
    }
    await expect(
      assistantAsk(
        "Was the invoice paid?",
        { db, queue: createInferenceQueue(client), budgetTokens: 3000 },
        { deadlineMs: 10 }
      )
    ).rejects.toThrow("cut off")
    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(true)
  })

  test("stops when core stops", async () => {
    const controller = new AbortController()
    controller.abort()
    const { requests, queue } = queueAnswering([plan("invoice"), "Paid."])
    await expect(
      assistantAsk(
        "Was the invoice paid?",
        { db, queue, budgetTokens: 3000 },
        { signal: controller.signal }
      )
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(requests).toEqual([])
  })
})
