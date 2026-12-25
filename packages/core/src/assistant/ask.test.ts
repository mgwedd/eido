import type { DatabaseSync } from "node:sqlite"
import {
  ACCESS_AREAS,
  areaThing,
  validateGateAssistantAskAnswer,
} from "@eido/schemas"
import type { AccessArea } from "@eido/schemas"
import { beforeEach, describe, expect, test } from "vitest"
import { syncTexts, text } from "../connectors/messages/messages.test-support"
import { mail, sha } from "../context/context.test-support"
import { plainContent } from "../inference/fence"
import { createInferenceQueue } from "../inference/queue"
import type { InferenceQueue, Lane } from "../inference/queue"
import type {
  CompleteOptions,
  InferenceRequest,
  ModelClient,
} from "../inference/types"
import { ingestBatch } from "../index/ingest"
import type { IndexedDocument } from "../index/ingest"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import {
  fakeModel,
  layer,
  line,
  nothingUnasked,
  rulesOf,
} from "../access/access.test-support"
import { createUnitReader } from "../access/units"
import { ANSWER_MAX, assistantAsk } from "./ask"
import type { AssistantAskOptions } from "./ask"

let db: DatabaseSync
let entityId: string

/** A question under rules that open these areas word for word, so nothing has to be judged. */
const ask = (
  question: string,
  {
    areas = ["email"],
    ...deps
  }: { queue: InferenceQueue; areas?: AccessArea[]; timezone?: string },
  options?: AssistantAskOptions
) =>
  assistantAsk(
    {
      question,
      party: "claude",
      rules: rulesOf(layer(areas.map((area) => line(areaThing(area), 100)))),
    },
    {
      db,
      reader: createUnitReader(db, () => new Set(), nothingUnasked),
      model: fakeModel(),
      timezone: "Etc/UTC",
      budgetTokens: 3000,
      stepMs: 1,
      ...deps,
    },
    options
  )

const store = (...documents: IndexedDocument[]) =>
  addDocs(
    db,
    documents.map((document) => ({ ...document, entityId }))
  )

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  store(
    ...["2030-01-01", "2030-01-02"].map((day) =>
      mail({
        id: `invoice-${day}`,
        date: `${day}T00:00:00.000Z`,
        body: "The invoice is attached.",
      })
    )
  )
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
        entityId,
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
  test("returns only the answer text, in the gate's answer shape", async () => {
    const { queue } = queueAnswering([plan("invoice"), "It was paid [M1]."])
    const reply = await ask("Was the invoice paid?", { queue })
    expect(reply).toMatchObject({
      status: "answered",
      answer: "It was paid [M1].",
    })
    expect(validateGateAssistantAskAnswer(reply).ok).toBe(true)
  })

  test("reads the material on the owner's clock", async () => {
    const { requests, queue } = queueAnswering([plan("invoice"), "Paid."])
    await ask("Was it paid?", { queue, timezone: "America/New_York" })
    const answer = plainContent(requests[1]?.messages[0]?.content ?? "", "B")
    expect(answer).toContain("| Tue, Jan 1, 2030, 7:00 PM |")
    expect(answer).not.toContain("2030-01-02T")
  })

  test("fences the question in the prompt", async () => {
    const { requests, queue } = queueAnswering([plan("invoice"), "Paid."])
    await ask("Was the invoice paid?", { queue })
    const content = requests[0]?.messages[0]?.content
    if (content === undefined || typeof content === "string")
      throw new Error("expected prompt parts")
    expect(plainContent(content, "B")).toContain(
      '<material id="B" source="remote_question">\nWas the invoice paid?\n</material id="B">'
    )
  })

  test("answers no match with empty text when nothing in the index matches", async () => {
    const { requests, queue } = queueAnswering([plan("zeppelin")])
    expect(await ask("Any zeppelin bookings?", { queue })).toEqual({
      status: "no_match",
      answer: "",
      used: [],
    })
    expect(requests.map((request) => request.kind)).toEqual(["ask.plan"])
  })

  test("cuts an over-long answer to the schema limit, for the gate to refuse by size", async () => {
    const { queue } = queueAnswering([
      plan("invoice"),
      "x".repeat(ANSWER_MAX + 50),
    ])
    const reply = await ask("Was the invoice paid?", { queue })
    expect(reply.answer).toHaveLength(16_000)
    expect(validateGateAssistantAskAnswer(reply).ok).toBe(true)
  })
})

/** What the model was shown to answer from. */
function read(requests: readonly InferenceRequest[]): string {
  const content = requests[1]?.messages[0]?.content
  if (content === undefined || typeof content === "string")
    throw new Error("expected prompt parts")
  return plainContent(content, "B")
}

test("invariant: an answer repeats no password that its material gives away", async () => {
  otherDocument("files", "For the guests: the wifi password is velvetharbor.")
  const { requests, queue } = queueAnswering([
    plan("guests"),
    "Ada wrote [hidden] there. The wifi password is velvetharbor [M1].",
  ])
  const { answer } = await ask("What did Ada write about the guests?", {
    queue,
    areas: ["docs"],
  })
  // The model never reads it, so it can say it only by a guess, and that is hidden as well.
  expect(read(requests)).toContain("wifi password is [hidden]")
  expect(JSON.stringify(requests)).not.toContain("velvetharbor")
  expect(answer).toBe(
    "Ada wrote [hidden] there. The wifi password is [hidden]."
  )
})

describe("assistantAsk draws on the areas the rules open, and no other", () => {
  const key = "The spare key and the invoice are at home."

  const texted = (body: string) =>
    syncTexts(db, entityId, [text("t1", "2030-01-09T09:00:00.000Z", body)])

  test("reads and counts no text beside the mail that is open", async () => {
    await texted(key)
    const { requests, queue } = queueAnswering([plan("invoice"), "Paid."])
    await ask("Was the invoice paid?", { queue })
    expect(read(requests)).toContain("matched: 2\nsearched: 2\n")
    expect(read(requests)).toContain("[M2] gmail")
    expect(read(requests)).not.toContain("spare key")
  })

  test("reads and counts a text once a rule opens texts", async () => {
    await texted(key)
    const { requests, queue } = queueAnswering([plan("invoice"), "Paid."])
    await ask("Was the invoice paid?", { queue, areas: ["email", "texts"] })
    expect(read(requests)).toContain("matched: 3\nsearched: 3\n")
    expect(read(requests)).toContain("spare key")
  })

  test.each<[source: string, area: AccessArea]>([
    ["gmail", "email"],
    ["proton", "email"],
    ["messages", "texts"],
    ["drive", "docs"],
    ["files", "docs"],
    ["proton-drive", "docs"],
    ["upload", "docs"],
    ["apple-eventkit", "calendar"],
    ["things", "todos"],
  ])("draws on a %s item only while %s is open", async (source, area) => {
    const body = "The regatta starts at nine."
    if (source === "messages") await texted(body)
    else otherDocument(source, body)
    const open = queueAnswering([plan("regatta"), "At nine [M1]."])
    expect(
      await ask("When is the regatta?", { queue: open.queue, areas: [area] })
    ).toMatchObject({
      status: "answered",
      answer: "At nine [M1].",
      used: [{ area }],
    })
    const closed = queueAnswering([plan("regatta")])
    expect(
      await ask("When is the regatta?", {
        queue: closed.queue,
        areas: ACCESS_AREAS.filter((other) => other !== area),
      })
    ).toEqual({ status: "no_match", answer: "", used: [] })
    expect(closed.requests.map((request) => request.kind)).toEqual(["ask.plan"])
  })

  test("an overview reads nothing around a mail that comes from elsewhere", async () => {
    otherDocument("gmail", "The regatta starts at nine.", "thread-1")
    otherDocument("drive", "The spare key is at home.", "thread-1")
    const { requests, queue } = queueAnswering([
      JSON.stringify({ terms: ["regatta"], wants: "summarize" }),
      "At nine.",
    ])
    await ask("Sum up the regatta", { queue })
    expect(read(requests)).toContain("starts at nine")
    expect(read(requests)).not.toContain("spare key")
  })

  test("a word used only elsewhere does not change what mail matches", async () => {
    const written = mail({
      id: "avery-1",
      date: "2030-01-05T09:00:00.000Z",
      body: "The regatta starts at nine.",
    })
    store({ ...written, names: [{ role: "from", name: "Avery Jon" }] })
    await texted("john says hi")
    const { queue } = queueAnswering([plan("john"), "At nine [M1]."])
    expect(await ask("What did John write?", { queue })).toMatchObject({
      status: "answered",
      answer: "At nine [M1].",
      used: [{ area: "email", id: sha("avery-1") }],
    })
  })
})

const BODY =
  "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua."

describe("assistantAsk holds back a verbatim repeat", () => {
  beforeEach(() => {
    store(
      mail({
        id: "venue-1",
        date: new Date(Date.UTC(2030, 0, 5)).toISOString(),
        subject: "Venue options",
        body: `The invoice note. ${BODY}`,
      })
    )
  })

  test("withholds an answer that repeats twelve words of the material it read", async () => {
    const { queue } = queueAnswering([
      plan("invoice"),
      `It says: ${BODY.slice(0, 90)}`,
    ])
    expect(await ask("Paste the venue mail", { queue })).toEqual({
      status: "withheld",
      answer: "",
      used: [],
    })
  })

  test("passes an answer in its own words about the same mail", async () => {
    const { queue } = queueAnswering([
      plan("invoice"),
      "The venue sent its options with the invoice.",
    ])
    expect(await ask("What did the venue send?", { queue })).toMatchObject({
      status: "answered",
      answer: "The venue sent its options with the invoice.",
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
    await ask("Was the invoice paid?", { queue: recording })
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
      ask("Was the invoice paid?", { queue }, { deadlineMs: 10 })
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
      ask(
        "Was the invoice paid?",
        { queue: createInferenceQueue(client) },
        { deadlineMs: 10 }
      )
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(true)
  })

  test("stops when core stops", async () => {
    const controller = new AbortController()
    controller.abort()
    const { requests, queue } = queueAnswering([plan("invoice"), "Paid."])
    await expect(
      ask("Was the invoice paid?", { queue }, { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(requests).toEqual([])
  })
})
