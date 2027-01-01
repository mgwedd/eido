import PostalMime from "postal-mime"
import type { Email, PostalMimeOptions, RawEmail } from "postal-mime"
import { CUT, htmlToText, MAX_TEXT_CHARS, stripInvisible } from "./html-text"

// postal-mime joins the parts of a message into one text, in the order they stand, and turns an HTML
// part that has no plain version into text by rules of its own. It has no setting for that, so this
// file reaches into the parser: each such part gets a plain version made by `htmlToText`, and the
// parser joins them again. The version of postal-mime is pinned, and a parser that no longer looks
// like this one makes `parseWithText` read the page as a whole.

type Item = { type: "text"; value: string } | { type: "subMessage" }
type Part = { plain?: Item[]; html?: Item[] }

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const isItem = (value: unknown): value is Item =>
  isObject(value) &&
  (value["type"] === "subMessage" ||
    (value["type"] === "text" && typeof value["value"] === "string"))

const isItems = (value: unknown): value is Item[] | undefined =>
  value === undefined || (Array.isArray(value) && value.every(isItem))

const isPart = (value: unknown): value is Part =>
  isObject(value) && isItems(value["plain"]) && isItems(value["html"])

const says = (items: Item[] | undefined): boolean =>
  items?.some(
    (item) => item.type !== "text" || stripInvisible(item.value).trim() !== ""
  ) ?? false

/** The text of the message `parser` has read, or undefined when it cannot be had from its parts. */
function joinedText(parser: PostalMime): string | undefined {
  const held: unknown = Reflect.get(parser, "textMap")
  const types: unknown = Reflect.get(parser, "textTypes")
  const join: unknown = Reflect.get(parser, "renderTextContent")
  if (
    !(held instanceof Map) ||
    !(types instanceof Set) ||
    typeof join !== "function"
  )
    return undefined
  const parts: unknown[] = [...held.values()]
  if (!parts.every(isPart)) return undefined
  let charsLeft = MAX_TEXT_CHARS
  const convert = (item: Item): Item => {
    if (item.type !== "text") return item
    const value = charsLeft > 0 ? htmlToText(item.value) : CUT
    charsLeft -= value.length
    return { type: "text", value }
  }
  for (const part of parts)
    if (part.html !== undefined && !says(part.plain))
      part.plain = part.html.map(convert)
  types.add("plain")
  Reflect.apply(join, parser, [])
  const content: unknown = Reflect.get(parser, "textContent")
  const text = isObject(content) ? content["plain"] : undefined
  return typeof text === "string" ? text : undefined
}

/** Reads `raw`, and gives the text of all its parts that a reader sees. */
export async function parseWithText(
  raw: RawEmail,
  options?: PostalMimeOptions
): Promise<{ email: Email; text: string }> {
  const parser = new PostalMime(options)
  const email = await parser.parse(raw)
  const text =
    email.html === undefined
      ? (email.text ?? "")
      : (joinedText(parser) ?? htmlToText(email.html))
  return { email, text }
}
