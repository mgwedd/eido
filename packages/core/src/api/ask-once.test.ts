import { GateUnavailableError, GateUnconfirmedError } from "@eido/gate"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { AskResult } from "../ask/types"
import {
  storeFixture,
  type StoreFixture,
} from "../conversation/conversation.test-support"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import { createAskOnce } from "./ask-once"
import { createApiHandler } from "./handler"
import type { ApiDeps, ApiHandler } from "./handler"

// A question sent again with its `askId`: it gets the first one's answer and proposes nothing more.

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e"
const STREAM = { accept: "text/event-stream" }

const resultOf = (answer: string): AskResult => ({
  status: "answered",
  answer,
  citations: [],
  coverage: { searched: 0, matched: 0, readInFull: 0, label: "none" },
  facts: { matchCount: 0 },
  figures: [],
  followUps: [],
  droppedTags: [],
  possiblyTruncated: false,
})

type Ask = NonNullable<ApiDeps["ask"]>

function handlerWith(ask: Ask, extra: Partial<ApiDeps> = {}): ApiHandler {
  return createApiHandler({
    profile: createProfileStore(openIndex(":memory:"), {
      audit: () => Promise.resolve(),
    }),
    allowedHosts: ["core.test"],
    ask,
    ...extra,
  })
}

function send(
  handler: ApiHandler,
  body: object = {},
  headers: Record<string, string> = {}
): Promise<Response> {
  return handler(
    new Request("http://core.test/ask", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ question: "Add milk", askId: ID, ...body }),
    })
  )
}

const errorEvent = (code: string, message: string): string =>
  `event: error\ndata: ${JSON.stringify({ error: { code, message } })}\n\n`

describe("a question asked again with the same askId", () => {
  test("is answered from the first, as JSON and as a stream", async () => {
    let n = 0
    const handler = handlerWith(() =>
      Promise.resolve(resultOf(`Answer ${String(++n)}`))
    )
    expect(await (await send(handler)).json()).toEqual(resultOf("Answer 1"))
    expect(await (await send(handler)).json()).toEqual(resultOf("Answer 1"))
    expect(await (await send(handler, {}, STREAM)).text()).toBe(
      `event: final\ndata: ${JSON.stringify(resultOf("Answer 1"))}\n\n`
    )
    expect(n).toBe(1)
  })

  test("waits for the first while that is still running", async () => {
    let answer: (result: AskResult) => void = () => undefined
    const ask = vi.fn<Ask>(
      () =>
        new Promise((resolve) => {
          answer = resolve
        })
    )
    const handler = handlerWith(ask)
    const first = send(handler, {}, STREAM)
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1))
    const again = send(handler)
    answer(resultOf("Done."))
    expect(await (await again).json()).toEqual(resultOf("Done."))
    expect(await (await first).text()).toContain("event: final")
    expect(ask).toHaveBeenCalledTimes(1)
  })

  test.each([
    ["the model was down", new Error("model down"), "busy"],
    [
      "the gate was never reached",
      new GateUnavailableError("down"),
      "gate_unavailable",
    ],
  ])("runs again when %s, for nothing was proposed", async (_, error, code) => {
    const ask = vi
      .fn<Ask>()
      .mockRejectedValueOnce(error)
      .mockResolvedValue(resultOf("Done."))
    const handler = handlerWith(ask)
    const failed = await send(handler)
    expect(failed.status).toBe(503)
    expect(await failed.json()).toMatchObject({ error: { code } })
    expect((await send(handler)).status).toBe(200)
  })

  test("never runs again when the first may have made a change", async () => {
    const ask = vi.fn<Ask>(() =>
      Promise.reject(new GateUnconfirmedError("no answer"))
    )
    const handler = handlerWith(ask)
    const failed = await send(handler)
    expect(failed.status).toBe(503)
    expect(await failed.json()).toEqual({
      error: { code: "unconfirmed", message: "a change may have been made" },
    })
    expect(await (await send(handler, {}, STREAM)).text()).toBe(
      errorEvent("unconfirmed", "a change may have been made")
    )
    expect(ask).toHaveBeenCalledTimes(1)
  })

  test("does not hand one question's answer to another", async () => {
    const ask = vi.fn<Ask>(() => Promise.resolve(resultOf("Done.")))
    let role: "owner" | "assistant" = "owner"
    const handler = handlerWith(ask, {
      admit: () =>
        Promise.resolve({ role, ended: () => Promise.resolve(null) }),
    })
    await send(handler)
    const other = await send(handler, { question: "Add bread" })
    expect(other.status).toBe(422)
    expect(await other.json()).toMatchObject({
      error: { code: "invalid", fields: [{ field: "askId" }] },
    })
    role = "assistant"
    expect((await send(handler)).status).toBe(422)
    expect(ask).toHaveBeenCalledTimes(1)
  })

  test("without an askId every question runs", async () => {
    const ask = vi.fn<Ask>(() => Promise.resolve(resultOf("Done.")))
    const handler = handlerWith(ask)
    await send(handler, { askId: undefined })
    await send(handler, { askId: undefined })
    expect(ask).toHaveBeenCalledTimes(2)
  })
})

describe("a question core no longer remembers", () => {
  let fixture: StoreFixture
  beforeEach(() => {
    fixture = storeFixture()
  })
  afterEach(() => fixture.cleanup())

  test("is unconfirmed when it is stored: whether it made a change is not known", async () => {
    await fixture.store.appendTurn("ask", {
      id: ID,
      role: "user",
      text: "Add milk",
      at: "2030-03-01T12:00:00.000Z",
      sources: [],
    })
    const ask = vi.fn<Ask>(() => Promise.resolve(resultOf("Done.")))
    const handler = handlerWith(ask, { conversations: fixture.store })
    expect(await (await send(handler)).json()).toMatchObject({
      error: { code: "unconfirmed" },
    })
    expect(ask).not.toHaveBeenCalled()
    const fresh = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
    expect((await send(handler, { askId: fresh })).status).toBe(200)
  })

  test("is the oldest of more than a hundred", () => {
    const once = createAskOnce(() => false)
    const asked = {
      role: "owner",
      conversationId: "ask",
      question: "x",
    } as const
    const answer = Promise.resolve(resultOf("Done."))
    for (let i = 0; i <= 100; i++)
      once.remember(`id-${String(i)}`, asked, answer)
    expect(once.earlier("id-0", asked)).toBeUndefined()
    expect(once.earlier("id-1", asked)).toBe(answer)
  })
})
