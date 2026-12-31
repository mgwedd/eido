/**
 * An emoji as people type it, whose joiners and variation selectors belong to it, or a character
 * nobody sees: control, format (zero-width, direction) and line separator characters, lone
 * surrogates, fillers, and the empty Braille pattern.
 */
const EMOJI_OR_HIDDEN = new RegExp(
  String.raw`(\p{RGI_Emoji})|[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]`,
  "gv"
)

/** A name without the characters that a screen shows as nothing, or that turn the text around them. */
export const withoutHidden = (name: string): string =>
  name.replace(EMOJI_OR_HIDDEN, (_, emoji: string | undefined) => emoji ?? "")

/** Whether a name reads differently from what it is. */
export const hasHidden = (name: string): boolean => withoutHidden(name) !== name

/**
 * How two names compare: full-width letters, capitals and the kind or number of spaces do not make
 * one name another, since nobody could tell the two apart on a screen.
 */
export const plainName = (name: string): string =>
  name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()
