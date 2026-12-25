// Emoji may hold a joiner and a presentation mark, which are invisible anywhere else.
const EMOJI =
  /\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)?(?:\u200D\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)?)*|[0-9#*]\uFE0F\u20E3/gu
const UNSEEN =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu

/** The text without its emoji, to look for what cannot be seen in the rest. */
export const withoutEmoji = (text: string): string => text.replace(EMOJI, "")

/** Whether a text that holds no emoji has a character nobody can see, a line break included. */
export const holdsUnseen = (text: string): boolean => text.search(UNSEEN) !== -1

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
