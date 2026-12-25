// Emoji may hold a joiner and a presentation mark, which are invisible anywhere else.
const EMOJI =
  /\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)?(?:\u200D\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)?)*|[0-9#*]\uFE0F\u20E3/gu
const UNSEEN =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu

/** The text without its emoji, to look for what cannot be seen in the rest. */
const withoutEmoji = (text: string): string => text.replace(EMOJI, "")

/** Whether a text that holds no emoji has a character nobody can see, a line break included. */
const holdsUnseen = (text: string): boolean => text.search(UNSEEN) !== -1

/** Enough blank space to push text out of sight on a card. */
const GAP = /(?:[^\S\n]*\n){6}|[^\S\n]{21}/u

/** Enough stacked marks to draw over the text around them. */
const STACKED = /\p{M}{4}/u

/** Why the owner would not see a text on a card as it is sent, or undefined. */
export function unseenProblem(text: string): string | undefined {
  const plain = withoutEmoji(text)
  if (holdsUnseen(plain.replaceAll("\n", "")))
    return "holds a tab, a control character or an invisible one; use plain text"
  if (STACKED.test(plain)) return "holds stacked marks; use plain text"
  return GAP.test(plain) ? "holds a long run of blank space" : undefined
}

/** Joiners that letters of another script, such as Persian, need to read right. */
const SCRIPT_JOINER =
  /(?<=(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])[\p{L}\p{M}])[\u200C\u200D]/gu

const MARKABLE = new RegExp(
  `${EMOJI.source}|${SCRIPT_JOINER.source}|(${UNSEEN.source})`,
  "gu"
)

/** The text on one line, with a mark for each character nobody can see or that reorders it. */
export const markUnseen = (text: string): string =>
  text.replace(MARKABLE, (kept, unseen?: string) =>
    unseen === undefined ? kept : "\uFFFD"
  )
