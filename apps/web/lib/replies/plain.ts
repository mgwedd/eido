// Message text, names and subjects come from outside: they are shown as text, never as markup or
// links, and what a person cannot see in them is taken out or made visible.

// What a person cannot see, or what reorders what they see: control and format characters, direction
// marks, tags, fillers and lone halves of a character. Kept are the joiners and marks that belong
// to an emoji, or that letters of another script need.
const UNSEEN = new RegExp(
  [
    String.raw`\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|[\ufe0e\ufe0f])?(?:\u200d\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\ufe0f)?)*`,
    String.raw`[0-9#*]\ufe0f\u20e3`,
    String.raw`(?<=(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])[\p{L}\p{M}])[\u200c\u200d]`,
    String.raw`(?<=\p{Script=Han})[\u{e0100}-\u{e01ef}]`,
    String.raw`((?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Default_Ignorable_Code_Point}\u2800])`,
  ].join("|"),
  "gu"
)

const lines = (text: string): string =>
  text.replace(/\r\n|[\u2028\u2029]/g, "\n")

const replaceUnseen = (text: string, mark: string): string =>
  lines(text).replace(UNSEEN, (kept, unseen?: string) =>
    unseen === undefined ? kept : mark
  )

/** Text from outside without its invisible and direction-changing characters. */
export const plain = (text: string): string => replaceUnseen(text, "")

/** What is about to be signed: a character that cannot be seen shows as a mark instead. */
export const exact = (text: string): string => replaceUnseen(text, "\ufffd")

const ISOLATED = /(\u2068[^\u2068\u2069]*\u2069)/u

/**
 * A title the same way. A title of ours isolates the name in it (`textRecipient`), so that one
 * written right to left stays in its place: those two marks do their work and are not shown.
 */
export const exactTitle = (title: string): string =>
  title
    .split(ISOLATED)
    .map((part) =>
      ISOLATED.test(part)
        ? `\u2068${exact(part.slice(1, -1))}\u2069`
        : exact(part)
    )
    .join("")

/** Whether `text` holds something a person cannot see. */
export const hasUnseen = (text: string): boolean => plain(text) !== lines(text)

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
