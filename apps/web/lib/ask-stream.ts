import { validateCoreApiAskResponse, validateCoreApiError } from "@eido/schemas"
import type { CoreApiAskResponse } from "@eido/schemas"

/**
 * Why a question got no answer: the connection dropped (core may still be working on it), the
 * session ended, core could not run the model, or anything else.
 */
export type AskFailure = "network" | "unauthenticated" | "busy" | "other"

/** How a streamed Ask ended. */
export type AskStreamEnd =
  | { status: "ready"; value: CoreApiAskResponse }
  | { status: "error"; reason: AskFailure }

/** Something the search found, sent before the words about it. */
export type FoundItem = {
  documentId: string
  source: string
  title?: string
  occurredAt?: string
}

/** What a streamed answer says before it is whole. */
export type AskHearing = {
  onText: (delta: string) => void
  onFound?: (items: readonly FoundItem[]) => void
}

type ServerEvent = { event: string; data: string }

/** One `event:` / `data:` block of a server-sent event stream; a block with no data is skipped. */
function parseBlock(block: string): ServerEvent | undefined {
  let event = "message"
  const data: string[] = []
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim()
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart())
  }
  return data.length === 0 ? undefined : { event, data: data.join("\n") }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function deltaText(data: string): string | undefined {
  const payload = parseJson(data)
  if (typeof payload !== "object" || payload === null || !("text" in payload))
    return undefined
  return typeof payload.text === "string" ? payload.text : undefined
}

const FOUND_LIMIT = 5

function foundItem(value: unknown): FoundItem[] {
  if (typeof value !== "object" || value === null) return []
  if (!("documentId" in value) || !("source" in value)) return []
  const { documentId, source } = value
  if (typeof documentId !== "string" || typeof source !== "string") return []
  const title = "title" in value ? value.title : undefined
  const occurredAt = "occurredAt" in value ? value.occurredAt : undefined
  return [
    {
      documentId,
      source,
      ...(typeof title === "string" ? { title } : {}),
      ...(typeof occurredAt === "string" ? { occurredAt } : {}),
    },
  ]
}

/** The items of a `found` event. One that cannot be read shows nothing and never ends the answer. */
function foundItems(data: string): FoundItem[] {
  const payload = parseJson(data)
  if (typeof payload !== "object" || payload === null || !("items" in payload))
    return []
  return Array.isArray(payload.items)
    ? payload.items.flatMap(foundItem).slice(0, FOUND_LIMIT)
    : []
}

/** What a core error body says: its busy answer, or any other. */
export function failureOf(body: unknown): AskFailure {
  const checked = validateCoreApiError(body)
  return checked.ok && checked.value.error.code === "busy" ? "busy" : "other"
}

const other: AskStreamEnd = { status: "error", reason: "other" }
const dropped: AskStreamEnd = { status: "error", reason: "network" }

/**
 * Reads core's `POST /ask` event stream. `onFound` hears what the search found, `onText` each
 * `delta`; the text is provisional, and the `final` event's checked answer is what the page keeps. A stream that ends without a
 * valid `final` (an `error` event, a dropped connection, a payload that fails the schema) is an
 * error, with its reason: the text shown so far is not an answer.
 */
export async function readAskStream(
  body: ReadableStream<Uint8Array>,
  { onText, onFound }: AskHearing
): Promise<AskStreamEnd> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      buffer += decoder
        .decode(value, { stream: !done })
        .replaceAll("\r\n", "\n")
      let boundary = buffer.indexOf("\n\n")
      while (boundary !== -1) {
        const parsed = parseBlock(buffer.slice(0, boundary))
        buffer = buffer.slice(boundary + 2)
        boundary = buffer.indexOf("\n\n")
        if (parsed === undefined) continue
        if (parsed.event === "delta") {
          const text = deltaText(parsed.data)
          if (text === undefined) return other
          onText(text)
        } else if (parsed.event === "found") {
          const items = foundItems(parsed.data)
          if (items.length > 0) onFound?.(items)
        } else if (parsed.event === "final") {
          const checked = validateCoreApiAskResponse(parseJson(parsed.data))
          return checked.ok ? { status: "ready", value: checked.value } : other
        } else if (parsed.event === "error")
          return {
            status: "error",
            reason: failureOf(parseJson(parsed.data)),
          }
      }
      if (done) return dropped
    }
  } catch {
    return dropped
  } finally {
    await reader.cancel().catch(() => {})
  }
}
