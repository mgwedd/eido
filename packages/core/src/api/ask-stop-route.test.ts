import type { AddressInfo } from "node:net"
import type { Server } from "node:http"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { Logger } from "@eido/schemas"
import type { AskResult } from "../ask/types"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import { createAskStops } from "./ask-stops"
import { createApiHandler } from "./handler"
import type { ApiDeps, ApiHandler } from "./handler"
import { createApiServer } from "./server"

// Stopping a question, and telling a pressed Stop from a caller that only went away.

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e"

const RESULT: AskResult = {
  status: "answered",
  answer: "Done.",
  citations: [],
  coverage: { searched: 0, matched: 0, readInFull: 0, label: "none" },
  facts: { matchCount: 0 },
  figures: [],
  followUps: [],
  droppedTags: [],
  possiblyTruncated: false,
}

type Ask = NonNullable<ApiDeps["ask"]>

/** An ask that ends only when it is released or stopped, as the pipeline does. */
function heldAsk() {
  const signals: AbortSignal[] = []
  let release: () => void = () => undefined
  const ask: Ask = (_question, { signal, onText }) => {
    signals.push(signal)
    onText?.("Half an ans")
    return new Promise<AskResult>((resolve, reject) => {
      release = () => {
        resolve(RESULT)
      }
      if (signal.aborted) reject(new Error("aborted"))
      signal.addEventListener("abort", () => {
        reject(new Error("aborted"))
      })
    })
  }
  return { ask, signals, release: () => release() }
}

function handlerWith(ask: Ask | undefined, hosts = ["core.test"]): ApiHandler {
  return createApiHandler({
    profile: createProfileStore(openIndex(":memory:"), {
      audit: () => Promise.resolve(),
    }),
    allowedHosts: hosts,
    ...(ask === undefined ? {} : { ask }),
  })
}

function send(
  handler: ApiHandler,
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return handler(
    new Request(`http://core.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    })
  )
}

const STREAM = { accept: "text/event-stream" }

describe("POST /ask/stop", () => {
  test("stops the question it names and ends its stream with no error event", async () => {
    const held = heldAsk()
    const handler = handlerWith(held.ask)
    const response = await send(
      handler,
      "/ask",
      { question: "When?", askId: ID },
      STREAM
    )
    const stopped = await send(handler, "/ask/stop", { askId: ID })
    expect([stopped.status, await stopped.text()]).toEqual([204, ""])
    expect(held.signals[0]?.aborted).toBe(true)
    expect(await response.text()).toBe(
      'event: delta\ndata: {"text":"Half an ans"}\n\n'
    )
  })

  test("sends the answer of a question that ends all the same, since it is stored", async () => {
    let end: () => void = () => undefined
    const signals: AbortSignal[] = []
    const handler = handlerWith((_question, { signal, onText }) => {
      signals.push(signal)
      return new Promise<AskResult>((resolve) => {
        end = () => {
          onText?.("late")
          resolve(RESULT)
        }
      })
    })
    // An id stands for one question, so each round asks under its own.
    for (const [askId, headers] of [
      [ID, STREAM],
      [ID.replace(/^./, "1"), {}],
    ] as const) {
      const response = send(
        handler,
        "/ask",
        { question: "Add milk", askId },
        headers
      )
      await vi.waitFor(() => expect(signals.at(-1)?.aborted).toBe(false))
      await send(handler, "/ask/stop", { askId })
      expect(signals.at(-1)?.aborted).toBe(true)
      end()
      const text = await (await response).text()
      expect(text).toContain(JSON.stringify(RESULT))
      expect(text).not.toContain("late")
    }
  })

  test("leaves every other question running", async () => {
    const held = heldAsk()
    const handler = handlerWith(held.ask)
    const response = await send(handler, "/ask", { question: "When?" }, STREAM)
    await send(handler, "/ask/stop", { askId: ID })
    expect(held.signals[0]?.aborted).toBe(false)
    held.release()
    expect(await response.text()).toContain("event: final")
  })

  test("that overtakes its question stops it on arrival, once", async () => {
    const held = heldAsk()
    const handler = handlerWith(held.ask)
    await send(handler, "/ask/stop", { askId: ID })
    const plain = await send(handler, "/ask", { question: "When?", askId: ID })
    expect(plain.status).toBe(499)
    const again = send(handler, "/ask", { question: "When?", askId: ID })
    await vi.waitFor(() => expect(held.signals).toHaveLength(2))
    held.release()
    expect((await again).status).toBe(200)
  })

  test("refuses a body that names no question, and any method but POST", async () => {
    const handler = handlerWith(heldAsk().ask)
    const invalid = await send(handler, "/ask/stop", { askId: "all" })
    expect(invalid.status).toBe(422)
    expect(await invalid.json()).toHaveProperty("error.fields.0.field", "askId")
    const read = await handler(new Request("http://core.test/ask/stop"))
    expect(read.status).toBe(405)
  })

  test("is not served without a model", async () => {
    expect((await send(handlerWith(undefined), "/ask/stop", {})).status).toBe(
      404
    )
  })
})

test("the found event carries the matches, ahead of the text", async () => {
  const items = [{ documentId: "a".repeat(64), source: "gmail", title: "Slip" }]
  const handler = handlerWith((_question, caller) => {
    caller.onFound?.(items)
    caller.onText?.("Yes")
    return Promise.resolve(RESULT)
  })
  const response = await send(handler, "/ask", { question: "When?" }, STREAM)
  const text = await response.text()
  expect(text.split("\n\n").slice(0, 2)).toEqual([
    `event: found\ndata: ${JSON.stringify({ items })}`,
    'event: delta\ndata: {"text":"Yes"}',
  ])
})

describe("early stops", () => {
  test("are forgotten past a hundred, oldest first", () => {
    const stops = createAskStops()
    for (let i = 0; i <= 100; i++) stops.stop(`id-${String(i)}`)
    expect(stops.begin("id-0").signal.aborted).toBe(false)
    expect(stops.begin("id-1").signal.aborted).toBe(true)
  })

  test("a question that is over is no longer stopped by its id", () => {
    const stops = createAskStops()
    const first = stops.begin("id")
    first.end()
    stops.stop("id")
    expect(first.signal.aborted).toBe(false)
  })
})

describe("a caller that goes away", () => {
  let server: Server | undefined
  let lines: { event: string; fields: unknown }[]

  beforeEach(() => {
    lines = []
  })

  afterEach(async () => {
    server?.closeAllConnections()
    await new Promise((resolve) => server?.close(resolve))
  })

  async function serve(ask: Ask): Promise<string> {
    const log: Logger = (event, fields) => lines.push({ event, fields })
    let handler = handlerWith(ask)
    server = createApiServer((request) => handler(request), log)
    await new Promise<void>((resolve) =>
      server?.listen(0, "127.0.0.1", resolve)
    )
    const host = `127.0.0.1:${String((server.address() as AddressInfo).port)}`
    handler = handlerWith(ask, [host])
    return `http://${host}/ask`
  }

  test("stops a plain question, which is not logged as a failure", async () => {
    const held = heldAsk()
    const url = await serve(held.ask)
    const gone = new AbortController()
    const request = fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "When?" }),
      signal: gone.signal,
    })
    await vi.waitFor(() => expect(held.signals).toHaveLength(1))
    gone.abort()
    await expect(request).rejects.toMatchObject({ name: "AbortError" })
    await vi.waitFor(() =>
      expect(lines.at(-1)).toMatchObject({
        event: "request.end",
        fields: { route: "/ask", status: 499 },
      })
    )
    expect(held.signals[0]?.aborted).toBe(true)
    expect(lines.map((line) => line.event)).not.toContain("request.failed")
  }, 30_000)

  test("leaves a streamed question running, since a locked phone looks the same", async () => {
    const held = heldAsk()
    const url = await serve(held.ask)
    const gone = new AbortController()
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...STREAM },
      body: JSON.stringify({ question: "When?", askId: ID }),
      signal: gone.signal,
    })
    await response.body?.getReader().read()
    gone.abort()
    // The server has noticed: the request is over.
    await vi.waitFor(() =>
      expect(lines.at(-1)).toMatchObject({ event: "request.end" })
    )
    expect(held.signals[0]?.aborted).toBe(false)
    const stop = await fetch(`${url}/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ askId: ID }),
    })
    expect(stop.status).toBe(204)
    expect(held.signals[0]?.aborted).toBe(true)
  }, 30_000)

  test("an answered request never aborts its signal", async () => {
    const signals: AbortSignal[] = []
    const url = await serve((_question, { signal }) => {
      signals.push(signal)
      return Promise.resolve(RESULT)
    })
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ question: "When?" }),
    })
    expect(await response.json()).toEqual(RESULT)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(signals[0]?.aborted).toBe(false)
  }, 30_000)
})
