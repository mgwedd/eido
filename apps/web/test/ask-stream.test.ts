import { describe, expect, test } from "vitest"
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
  return { heard, onText: (delta: string) => heard.push(delta) }
}

describe("readAskStream", () => {
  test("hears each delta in order and returns the checked final answer", async () => {
    const { heard, onText } = collect()
    const end = await readAskStream(
      body([
        event("delta", { text: "The invoice " }),
        event("delta", { text: "was paid." }),
        event("final", answered),
      ]),
      onText
    )
    expect(heard).toEqual(["The invoice ", "was paid."])
    expect(end).toEqual({ status: "ready", value: answered })
  })

  test("reassembles an event split across chunks, even inside a multi-byte character", async () => {
    const { heard, onText } = collect()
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
    expect(await readAskStream(stream, onText)).toEqual({
      status: "ready",
      value: answered,
    })
    expect(heard).toEqual(["café"])
  })

  test("reads CRLF line endings", async () => {
    const { heard, onText } = collect()
    const crlf = (text: string) => text.replaceAll("\n", "\r\n")
    const end = await readAskStream(
      body([
        crlf(event("delta", { text: "Hi" })),
        crlf(event("final", answered)),
      ]),
      onText
    )
    expect(heard).toEqual(["Hi"])
    expect(end.status).toBe("ready")
  })

  test("a stream that drops before the final answer is an error, and the text shown stays provisional", async () => {
    const { heard, onText } = collect()
    const end = await readAskStream(
      body([event("delta", { text: "The invoice " })]),
      onText
    )
    expect(heard).toEqual(["The invoice "])
    expect(end).toEqual({ status: "error", reason: "network" })
  })

  test("a network failure partway is an error", async () => {
    const { onText } = collect()
    const end = await readAskStream(
      body([event("delta", { text: "The" })], new TypeError("network")),
      onText
    )
    expect(end).toEqual({ status: "error", reason: "network" })
  })

  test("an error event ends the stream as an error, whatever follows it", async () => {
    const { onText } = collect()
    const end = await readAskStream(
      body([
        event("delta", { text: "The" }),
        event("error", {
          error: { code: "busy", message: "ask is temporarily unavailable" },
        }),
        event("final", answered),
      ]),
      onText
    )
    expect(end).toEqual({ status: "error", reason: "busy" })
  })

  test("an unconfirmed change keeps its own reason", async () => {
    const unconfirmed = { error: { code: "unconfirmed", message: "x" } }
    expect(
      await readAskStream(body([event("error", unconfirmed)]), collect().onText)
    ).toEqual({ status: "error", reason: "unconfirmed" })
  })

  test("only core's busy code says the model is not answering", async () => {
    const reasonFor = async (data: unknown) =>
      readAskStream(body([event("error", data)]), collect().onText)
    expect(
      await reasonFor({ error: { code: "invalid", message: "Lorem ipsum" } })
    ).toEqual({ status: "error", reason: "other" })
    expect(await reasonFor({ code: "busy" })).toEqual({
      status: "error",
      reason: "other",
    })
  })

  test("a final answer that fails the schema is an error", async () => {
    const { onText } = collect()
    const end = await readAskStream(
      body([event("final", { ...answered, status: "invented" })]),
      onText
    )
    expect(end).toEqual({ status: "error", reason: "other" })
  })

  test.each([
    ["a delta that is not JSON", "event: delta\ndata: {nope\n\n"],
    ["a delta with no text", event("delta", { other: 1 })],
    ["a delta whose text is not a string", event("delta", { text: 3 })],
  ])("%s is an error", async (_name, chunk) => {
    const { heard, onText } = collect()
    expect(await readAskStream(body([chunk]), onText)).toEqual({
      status: "error",
      reason: "other",
    })
    expect(heard).toEqual([])
  })

  test("ignores events it does not know and comment lines", async () => {
    const { heard, onText } = collect()
    const end = await readAskStream(
      body([
        ": keep-alive\n\n",
        event("progress", { step: 1 }),
        event("delta", { text: "Hi" }),
        event("final", answered),
      ]),
      onText
    )
    expect(heard).toEqual(["Hi"])
    expect(end.status).toBe("ready")
  })

  test("stops reading at the final answer", async () => {
    const { heard, onText } = collect()
    const end = await readAskStream(
      body([event("final", answered) + event("delta", { text: "late" })]),
      onText
    )
    expect(end.status).toBe("ready")
    expect(heard).toEqual([])
  })
})
