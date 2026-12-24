import { foldText, readsAsAddress } from "@eido/schemas"

// One mail address detector for everything eido sends to the remote assistant (ADR 0018). Core
// uses it to drop a name or subject that holds an address before it answers, and the gate uses
// it again on what core sends, so a missed case in one is caught by the other. It errs towards
// finding an address: a false match only withholds a line of text. The forms it knows are those of
// the finder that hides text for every reader (ADR 0023).

const ENTITIES: readonly (readonly [RegExp, string])[] = [
  [/&#0*64;?|&#x0*40;?|&commat;/giu, "@"],
  [/&#0*46;?|&#x0*2e;?|&period;/giu, "."],
]

/**
 * Folds text to the form the detector reads: NFKC (so a fullwidth ＠ or ． becomes @ or .), with
 * invisible characters removed and the HTML entities for @ and . decoded. A line separator is a
 * line break, not an invisible character, so what follows one still starts a line.
 */
export function normalizeText(text: string): string {
  let folded = foldText(text.replace(/[\u2028\u2029]/gu, "\n"))
  for (const [entity, char] of ENTITIES) folded = folded.replace(entity, char)
  return folded
}

/** True when the text holds something that reads as a mail address, however it is written. */
export function containsAddress(text: string): boolean {
  return readsAsAddress(normalizeText(text))
}
