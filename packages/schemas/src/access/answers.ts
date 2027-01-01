import { askedFor } from "./mask"

// What a mail answers can be what gives a secret away (ADR 0026): "What is the gate code?" in the
// email, and a bare "4821" in the reply. The reader never gets this text; the finder reads the
// reply under it.

/** Words for something that opens a door, an account or a card. */
const NAMES_SECRET =
  /\b(?:pass ?(?:word|code|phrase)s?|passwd|pwd|pin|cvv|cvc|otp|codes?|combination|lock ?box|(?:recovery|seed|api|access|wi-?fi|network|security) (?:key|phrase|words?)|log[- ]?ins?|token)\b/iu

/** At most this much of an email is read for it. */
const MOST = 20_000

/** The sentences of an email that ask for a password or a code, or name one; empty when none does. */
export const secretAsked = (text: string): string =>
  text
    .slice(0, MOST)
    .split(/(?<=[.?!])\s+|\n+/u)
    .filter((sentence) => NAMES_SECRET.test(sentence))
    .map((sentence) => askedFor(sentence.trim()))
    .filter((sentence) => sentence !== "")
    .join("\n")
