// One mail address detector for everything eido sends to the remote assistant (ADR 0018). Core
// uses it to drop a name or subject that holds an address before it answers, and the gate uses
// it again on what core sends, so a missed case in one is caught by the other. It errs towards
// finding an address: a false match only withholds a line of text.

const INVISIBLE = /[­​-‍⁠﻿]/gu
const ENTITIES: readonly (readonly [RegExp, string])[] = [
  [/&#0*64;?|&#x0*40;?|&commat;/giu, "@"],
  [/&#0*46;?|&#x0*2e;?|&period;/giu, "."],
]

/**
 * Folds text to the form the detector reads: NFKC (so a fullwidth ＠ or ． becomes @ or .), with
 * zero-width characters and soft hyphens removed and the HTML entities for @ and . decoded.
 */
export function normalizeText(text: string): string {
  let folded = text.normalize("NFKC").replace(INVISIBLE, "")
  for (const [entity, char] of ENTITIES) folded = folded.replace(entity, char)
  return folded
}

const LABEL = String.raw`[\p{L}\p{N}][\p{L}\p{N}_-]*`
const BRACKET_AT = String.raw`[\[({<]\s*at\s*[\])}>]`
const BRACKET_DOT = String.raw`[\[({<]\s*dot\s*[\])}>]`
const DOT = String.raw`(?:\s*\.\s*|\s+dot\s+|\s*${BRACKET_DOT}\s*)`
// A spelled-out at is common English ("lunch at noon"), so there the dot must be tight or spelled
// out and the last label must start with a letter, as a top-level domain does ("at 3.30" is a time).
const SPELLED_DOT = String.raw`(?:\.|\s+dot\s+|\s*${BRACKET_DOT}\s*)`
const TLD = String.raw`\p{L}[\p{L}\p{N}-]*`

const PATTERNS: readonly RegExp[] = [
  // user@host, including a host with no dot (user@localhost).
  /[\p{L}\p{N}._%+-]@[\p{L}\p{N}[]/u,
  // Spaces around the @ with a dotted host: "user @ example.com".
  new RegExp(
    String.raw`[\p{L}\p{N}._%+-]\s*@\s*${LABEL}(?:${DOT}${LABEL})*${DOT}${TLD}`,
    "u"
  ),
  // Letters spaced out on either side of the @: "a v e r y @ x", "x @ e x a m p l e".
  /(?:[\p{L}\p{N}]\s){2,}@|@\s?(?:[\p{L}\p{N}]\s){2,}/u,
  // A bracketed at: "user [at] example", "user(at)host".
  new RegExp(String.raw`[\p{L}\p{N}._%+-]\s*${BRACKET_AT}\s*${LABEL}`, "iu"),
  // A spelled-out at followed by a dotted host: "user at example dot com", "user at example.com".
  new RegExp(
    String.raw`[\p{L}\p{N}._%+-]\s+at\s+${LABEL}(?:${SPELLED_DOT}${LABEL})*${SPELLED_DOT}${TLD}`,
    "iu"
  ),
]

/** True when the text holds something that reads as a mail address, in any of the forms above. */
export function containsAddress(text: string): boolean {
  const folded = normalizeText(text)
  return PATTERNS.some((pattern) => pattern.test(folded))
}
