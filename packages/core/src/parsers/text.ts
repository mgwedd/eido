import { htmlToText, stripInvisible } from "../connectors/mail/html-text"
import { splitLines } from "./offsets"
import type { Section } from "./offsets"
import { normalizeMime } from "./sniff"
import { ParseFailed } from "./types"

// Plain-text uploads (txt, md, csv, json, yaml, log) and HTML. The bytes must be valid UTF-8
// with no NUL byte: anything else is a binary file or another encoding, and is refused rather
// than guessed at. HTML goes through the mail connectors' htmlToText, which drops scripts,
// styles, images and hidden text and fetches nothing. Characters a person cannot see but a
// model reads are stripped from every format, so the text quotes are checked against is what the
// owner sees.

const UTF8 = new TextDecoder("utf-8", { fatal: true })

/** The sections of one text or HTML file; throws `unsupported` for a binary file, `malformed` for invalid UTF-8. */
export function parseText(raw: Uint8Array, mime: string): Section[] {
  if (raw.includes(0)) {
    throw new ParseFailed(
      "unsupported",
      "the file holds NUL bytes, so it is binary, not text"
    )
  }
  let decoded: string
  try {
    decoded = UTF8.decode(raw)
  } catch {
    throw new ParseFailed("malformed", "the file is not valid UTF-8 text")
  }
  const text =
    normalizeMime(mime) === "text/html"
      ? htmlToText(decoded)
      : stripInvisible(decoded)
  return [{ lines: splitLines(text) }]
}
