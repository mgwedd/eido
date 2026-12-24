// Message text, names and subjects come from outside: they are shown as text, never as markup or
// links, and what a person cannot see in them is taken out or made visible.

/** Core's own set (core/connectors/mail/html-text.ts): zero width, direction marks and tags. */
const HIDDEN =
  /[\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|[\u{e0000}-\u{e007f}]|(?![\n\t])\p{Cc}/gu

/** Text from outside without its invisible and direction-changing characters. */
export const plain = (text: string): string => text.replace(HIDDEN, "")

/** What is about to be signed: a character that cannot be seen shows as a mark instead. */
export const exact = (text: string): string => text.replace(HIDDEN, "\ufffd")

/** The same on one line, and `none` when nothing is left to read. */
export const oneLine = (text: string | null, none: string): string =>
  plain(text ?? "")
    .replace(/\s+/g, " ")
    .trim() || none

export interface Gap {
  label: string
  start: number
  end: number
}

/** What a prepared reply leaves for the owner to fill in, and where each `[[gap]]` stands. */
export const gapsIn = (text: string): Gap[] =>
  [...text.matchAll(/\[\[([^[\]]+)\]\]/g)].map((match) => ({
    label: (match[1] ?? "").trim(),
    start: match.index,
    end: match.index + match[0].length,
  }))

/** Core's rule: a text that is blank or still holds a gap marker is never sent or saved. */
export const isUnfinished = (text: string): boolean =>
  text.trim() === "" || text.includes("[[") || text.includes("]]")
