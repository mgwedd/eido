import render from "dom-serializer"
import {
  DomHandler,
  isTag,
  isText,
  type ChildNode,
  type Document,
  type Element,
} from "domhandler"
import { compile } from "html-to-text"
import { Parser } from "htmlparser2"

// The output is only ever indexed and shown as untrusted text, never rendered.
const heading = { options: { uppercase: false } }
const convert = compile({
  wordwrap: false,
  // What it is given is limited below, where the text can say so.
  limits: { maxInputLength: undefined },
  selectors: [
    { selector: "a", options: { hideLinkHrefIfSameAsText: true } },
    ...["h1", "h2", "h3", "h4", "h5", "h6"].map((selector) => ({
      selector,
      ...heading,
    })),
  ],
})

// Mail is written by strangers, and one message must not take minutes or gigabytes. These are far
// above what a real message holds.
const MAX_ELEMENTS = 250_000
const MAX_STEPS_PER_CHAR = 30
export const MAX_TEXT_CHARS = 2_000_000
export const CUT = "[The rest is too long for eido to read.]"

const CHUNK = 1024

/**
 * Where to stop reading `html`: at its end, unless it is out of all proportion. The parser looks for
 * each closing tag among all that are open, so many of both would take it hours.
 */
function endOf(html: string): number {
  let depth = 0
  let elements = 0
  const parser = new Parser({
    onopentag: () => {
      depth += 1
      elements += 1
    },
    onclosetag: () => {
      depth -= 1
    },
  })
  let steps = 0
  let end = 0
  while (
    end < html.length &&
    elements <= MAX_ELEMENTS &&
    steps <= MAX_STEPS_PER_CHAR * html.length
  ) {
    const chunk = html.slice(end, end + CHUNK)
    parser.write(chunk)
    end += chunk.length
    steps += (chunk.split("</").length - 1) * depth
  }
  return end
}

/** Builds the tree without what is no part of the page, which can be most of a message. */
class PageHandler extends DomHandler {
  override oncomment(): void {}
  override oncommentend(): void {}
  override onprocessinginstruction(): void {}
}

/** `html` as a tree, and whether its end was left out. */
export function parseHtml(html: string): { doc: Document; cut: boolean } {
  const end = endOf(html)
  const handler = new PageHandler()
  // The parser takes some tags that never end for text, and a comment after one ends it.
  new Parser(handler).end(`${html.slice(0, end)}<!---->`)
  return { doc: handler.root, cut: end < html.length }
}

// Text a mail client would not show to the reader. Hidden text is how an injected instruction
// reaches the model while the owner, reading the same message, sees nothing.
const HIDDEN_STYLE =
  /display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|opacity\s*:\s*0(?![.\d]*[1-9])|font-size\s*:\s*0(?![.\d]*[1-9])|max-height\s*:\s*0(?![.\d]*[1-9])|color\s*:\s*transparent/i

const isHidden = ({ attribs }: Element): boolean =>
  "hidden" in attribs || HIDDEN_STYLE.test(attribs["style"] ?? "")

/** Elements whose content a mail client does not show as text. */
const NOT_TEXT: ReadonlySet<string> = new Set([
  "title",
  "script",
  "style",
  "img",
  "template",
  "iframe",
  "noembed",
  "noframes",
])

/**
 * Elements that are read as a plain block. The text in the first three would be written back as
 * markup, and conversion reads only the first body, which a message can have more than one of.
 */
const PLAIN_BLOCK: ReadonlySet<string> = new Set([
  "noscript",
  "xmp",
  "plaintext",
  "body",
])

/**
 * How deep an element may stand. Rendering and conversion call themselves once a level, and a
 * message can nest further than the call stack goes.
 */
const MAX_DEPTH = 256

/** Each of these is written before every line in it, so nesting them multiplies the text. */
const MARKS_LINES: ReadonlySet<string> = new Set(["blockquote", "ul", "ol"])
const MAX_MARKS = 10

/** A link that is not closed stands around all that follow it, and each gives its address. */
const MAX_LINKS = 8

/** The number stands before every line of its item, and a Roman one past 3999 cannot be written. */
const MAX_NUMBER = 1_000_000
const MAX_ROMAN = 100

/** Numbers a list from 1, or in figures, when its own numbers are out of all proportion. */
function plainNumbers({ attribs, children }: Element): void {
  const start = Number(attribs["start"] ?? 1)
  if (!(Math.abs(start) <= MAX_NUMBER)) delete attribs["start"]
  if (start < 1 || start + children.length > MAX_ROMAN) delete attribs["type"]
}

/** Where the walk is: the nodes of one element, and what stands around them. */
type Level = {
  from: ChildNode[]
  next: number
  into: ChildNode[]
  marks: number
  links: number
}

/**
 * Leaves in `doc` only what a reader sees, in its order, and says whether the end was left out. What
 * stands deeper than `MAX_DEPTH` follows the element it was in, so its text is kept.
 */
function keepShown(doc: Document): { cut: boolean } {
  const from = doc.children
  doc.children = []
  const levels: Level[] = [
    { from, next: 0, into: doc.children, marks: 0, links: 0 },
  ]
  let charsLeft = MAX_TEXT_CHARS
  for (let level = levels.at(-1); level !== undefined; level = levels.at(-1)) {
    const node = level.from[level.next]
    level.next += 1
    if (node === undefined) {
      levels.pop()
      continue
    }
    if (isText(node)) {
      const text = stripInvisible(node.data)
      node.data = text.slice(0, charsLeft)
      level.into.push(node)
      charsLeft -= text.length
    }
    if (charsLeft < 0) return { cut: true }
    // A comment is left out: what is in it could be markup once it is written back.
    if (!isTag(node) || NOT_TEXT.has(node.name) || isHidden(node)) continue
    if (node.name === "ol") plainNumbers(node)
    level.into.push(node)
    const marks = level.marks + (MARKS_LINES.has(node.name) ? 1 : 0)
    const links =
      level.links + (node.name === "a" && node.attribs["href"] ? 1 : 0)
    if (
      PLAIN_BLOCK.has(node.name) ||
      (marks > level.marks && marks > MAX_MARKS)
    )
      node.name = "div"
    if (links > MAX_LINKS) node.name = "span"
    const inside = node.children
    node.children = []
    levels.push({
      from: inside,
      next: 0,
      into: levels.length >= MAX_DEPTH ? level.into : node.children,
      marks,
      links,
    })
  }
  return { cut: false }
}

// Zero-width characters (not the joiners that emoji and some scripts need), bidi controls and the
// Unicode tag block: text a model reads but a person cannot see, or that reorders what they see.
const INVISIBLE =
  /[\u00ad\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu

export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, "")
}

/** The text in `doc` with nothing of its layout. */
function bareText(doc: Document): string {
  let text = ""
  const left: ChildNode[] = [...doc.children].reverse()
  for (let node = left.pop(); node !== undefined; node = left.pop()) {
    if (isText(node)) text += `${node.data} `
    if (isTag(node))
      for (const child of [...node.children].reverse()) left.push(child)
  }
  return text.replace(/\s+/g, " ")
}

function layOut(doc: Document): string {
  try {
    return convert(render(doc))
  } catch {
    // The converter fails on some markup, and the text is worth more than its layout.
    return bareText(doc)
  }
}

export function htmlToText(html: string): string {
  const { doc, cut } = parseHtml(html)
  const shown = keepShown(doc)
  const laidOut = layOut(doc)
  const text = stripInvisible(laidOut.slice(0, MAX_TEXT_CHARS))
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  return cut || shown.cut || laidOut.length > MAX_TEXT_CHARS
    ? `${text}\n\n${CUT}`.trim()
    : text
}
