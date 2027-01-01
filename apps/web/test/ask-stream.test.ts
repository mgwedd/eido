import { describe, expect, test, vi } from "vitest"
import { readAskStream } from "../lib/ask-stream"
import { answered } from "./fixtures/ask"

const encoder = new TextEncoder()

function event(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
}

/** A body that yields `chunks` as given, then ends (or errors when `failWith` is set). */
function body(
  chunks: readonly string[],
  failWith?: Error
): ReadableStream<Uint8Array> {
  let next = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[next]
      next += 1
      if (chunk !== undefined) controller.enqueue(encoder.encode(chunk))
      else if (failWith) controller.error(failWith)
      else controller.close()
    },
  })
}

function collect() {
  const heard: string[] = []
  return {
    heard,
    hearing: { onText: (delta: string) => void heard.push(delta) },
  }
}

describe("readAskStream", () => {
  test("hears each delta in order and returns the checked final answer", async () => {
    const { heard, hearing } = collect()
    const end = await readAskStream(
      body([
        event("delta", { text: "The invoice " }),
        event("delta", { text: "was paid." }),
        event("final", answered),
      ]),
      hearing
    )
    expect(heard).toEqual(["The invoice ", "was paid."])
    expect(end).toEqual({ status: "ready", value: answered })
  })

  test("reassembles an event split across chunks, even inside a multi-byte character", async () => {
    const { heard, hearing } = collect()
    const whole = encoder.encode(event("delta", { text: "café" }))
    const cut = whole.indexOf(0xc3) + 1
    const finalBytes = encoder.encode(event("final", answered))
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(whole.slice(0, cut))
        controller.enqueue(whole.slice(cut))
        controller.enqueue(finalBytes)
        controller.close()
      },
    })
    expect(await readAskStream(stream, hearing)).toEqual({
      status: "ready",
      value: answered,
    })
    expect(heard).toEqual(["café"])
  })

  test("reads CRLF line endings", async () => {
    const { heard, hearing } = collect()
    const crlf = (text: string) => text.replaceAll("\n", "\r\n")
    const end = await readAskStream(
      body([
        crlf(event("delta", { text: "Hi" })),
        crlf(event("final", answered)),
      ]),
      hearing
    )
    expect(heard).toEqual(["Hi"])
    expect(end.status).toBe("ready")
  })

  test("a stream that drops before the final answer is an error, and the text shown stays provisional", async () => {
    const { heard, hearing } = collect()
    const end = await readAskStream(
      body([event("delta", { text: "The invoice " })]),
      hearing
    )
    expect(heard).toEqual(["The invoice "])
    expect(end).toEqual({ status: "error", reason: "network" })
  })

  test("a network failure partway is an error", async () => {
    const { hearing } = collect()
    const end = await readAskStream(
      body([event("delta", { text: "The" })], new TypeError("network")),
      hearing
    )
    expect(end).toEqual({ status: "error", reason: "network" })
  })

  const found = {
    documentId: "a".repeat(64),
    source: "gmail",
    title: "The invoice",
  }
  const untitled = {
    documentId: "b".repeat(64),
    source: "files",
    occurredAt: "2030-01-02T00:00:00.000Z",
  }

  test("what the search found is heard before the words", async () => {
    const heard: unknown[] = []
    await readAskStream(
      body([
        event("found", {
          items: [found, untitled],
        }),
        event("delta", { text: "It was paid." }),
        event("final", answered),
      ]),
      {
        onFound: (items) => heard.push(items),
        onText: (delta) => heard.push(delta),
      }
    )
    expect(heard).toEqual([[found, untitled], "It was paid."])
  })

  test.each([
    ["no items", {}],
    ["items that are not a list", { items: "many" }],
    ["items with no document", { items: [{ source: "gmail" }, 7, null] }],
    ["items of the wrong type", { items: [{ documentId: 4, source: "x" }] }],
    ["more items than fit", { items: Array.from({ length: 6 }, () => found) }],
    ["nothing readable", null],
  ])(
    "a found event with %s shows nothing and the answer still comes",
    async (_name, data) => {
      const onFound = vi.fn()
      const end = await readAskStream(
        body([event("found", data), event("final", answered)]),
        { onText: () => {}, onFound }
      )
      expect(onFound).not.toHaveBeenCalled()
      expect(end).toEqual({ status: "ready", value: answered })
    }
  )

  test("an error event ends the stream as an error, whatever follows it", async () => {
    const { hearing } = collect()
    const end = await readAskStream(
      body([
        event("delta", { text: "The" }),
        event("error", {
          error: { code: "busy", message: "ask is temporarily unavailable" },
        }),
        event("final", answered),
      ]),
      hearing
    )
    expect(end).toEqual({ status: "error", reason: "busy" })
  })

  test("an unconfirmed change keeps its own reason", async () => {
    const unconfirmed = { error: { code: "unconfirmed", message: "x" } }
    expect(
      await readAskStream(
        body([event("error", unconfirmed)]),
        collect().hearing
      )
    ).toEqual({ status: "error", reason: "unconfirmed" })
  })

  test("a session that ended while the answer was written says so", async () => {
    const end = await readAskStream(
      body([
        event("delta", { text: "The" }),
        event("error", {
          error: { code: "unauthenticated", message: "sign in again" },
        }),
      ]),
      collect().hearing
    )
    expect(end).toEqual({ status: "error", reason: "unauthenticated" })
  })

  test("only core's busy code says the model is not answering", async () => {
    const reasonFor = async (data: unknown) =>
      readAskStream(body([event("error", data)]), collect().hearing)
    expect(
      await reasonFor({ error: { code: "invalid", message: "Lorem ipsum" } })
    ).toEqual({ status: "error", reason: "other" })
    expect(await reasonFor({ code: "busy" })).toEqual({
      status: "error",
      reason: "other",
    })
  })

  test("a final answer that fails the schema is an error", async () => {
    const { hearing } = collect()
    const end = await readAskStream(
      body([event("final", { ...answered, status: "invented" })]),
      hearing
    )
    expect(end).toEqual({ status: "error", reason: "other" })
  })

  test.each([
    ["a delta that is not JSON", "event: delta\ndata: {nope\n\n"],
    ["a delta with no text", event("delta", { other: 1 })],
    ["a delta whose text is not a string", event("delta", { text: 3 })],
  ])("%s is an error", async (_name, chunk) => {
    const { heard, hearing } = collect()
    expect(await readAskStream(body([chunk]), hearing)).toEqual({
      status: "error",
      reason: "other",
    })
    expect(heard).toEqual([])
  })

  test("ignores events it does not know and comment lines", async () => {
    const { heard, hearing } = collect()
    const end = await readAskStream(
      body([
        ": keep-alive\n\n",
        event("progress", { step: 1 }),
        event("delta", { text: "Hi" }),
        event("final", answered),
      ]),
      hearing
    )
    expect(heard).toEqual(["Hi"])
    expect(end.status).toBe("ready")
  })

  test("stops reading at the final answer", async () => {
    const { heard, hearing } = collect()
    const end = await readAskStream(
      body([event("final", answered) + event("delta", { text: "late" })]),
      hearing
    )
    expect(end.status).toBe("ready")
    expect(heard).toEqual([])
  })
})
