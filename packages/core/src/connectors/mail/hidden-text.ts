// Whether a mail hides text from whoever reads it. Every one of these characters is taken out before
// a mail is stored, so this is asked while it is parsed. Mail is full of invisible characters that
// hide nothing: joiners in emoji and in some scripts, marks for the direction of a phone number, a
// blank line that Outlook fills with one. Only what a person does not write by accident counts.
// Each pattern looks at a bounded stretch, so it takes time in proportion to the mail's length.

/** Letters written without invisible characters between them. */
const LETTER = String.raw`[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Nd}]`
const NO_WIDTH = String.raw`[\u200b-\u200d\u2060-\u2064\ufeff]`

const HIDES: readonly RegExp[] = [
  // Letters of the tag block, which draw nothing and spell anything.
  /[\u{e0000}-\u{e007f}]/u,
  // Two selectors in a row select nothing, and a run of them holds one byte each.
  /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]{2}/u,
  // A long run of characters without a width holds bits.
  new RegExp(`${NO_WIDTH}{8}`, "u"),
  // One of them inside a word keeps the word from being found.
  new RegExp(`${LETTER}${NO_WIDTH}{1,8}${LETTER}`, "u"),
  // What follows this one is shown backwards.
  /\u202e/u,
]

/** The flags of England, Scotland and Wales, spelled in the tag block. */
const FLAGS = /\u{1f3f4}[\u{e0061}-\u{e007a}]{2,6}\u{e007f}/gu

const ENTITY =
  /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(zwnj|zwj|ZeroWidthSpace));?/giu
const NAMED: Readonly<Record<string, string>> = {
  zwnj: "\u200c",
  zwj: "\u200d",
  zerowidthspace: "\u200b",
}

const charOf = (code: number): string =>
  code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
    ? " "
    : String.fromCodePoint(code)

/** Characters that HTML spells with a number or a name, as they are read. */
const decoded = (html: string): string =>
  html.replace(
    ENTITY,
    (_, hex?: string, decimal?: string, name?: string): string =>
      name === undefined
        ? charOf(hex === undefined ? Number(decimal) : Number.parseInt(hex, 16))
        : (NAMED[name.toLowerCase()] ?? " ")
  )

/** Whether plain text holds characters that a reader cannot see and a machine reads. */
export function hidesText(text: string): boolean {
  const plain = text.replace(FLAGS, "")
  return HIDES.some((pattern) => pattern.test(plain))
}

/** The same for an HTML part, where they can be written as entities too. */
export const htmlHidesText = (html: string): boolean => hidesText(decoded(html))
