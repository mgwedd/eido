import { randomInt } from "node:crypto"
import { findPrivate } from "@eido/schemas"
import type { AccessHide, MaskOptions, PrivateLabel } from "@eido/schemas"
import type { SensitivityPatterns } from "../sensitivity"

// Masking for the one kind of mail that may leave the Mac (ADR 0012, Lumo amendment). Links,
// addresses, phone numbers, long numbers, codes, street addresses and the names of the people on
// the thread are swapped for labels before the request is built, and swapped back in the reply.
// The table lives in one closure for one request: it is never stored, logged or returned, and the
// labels are random, so two requests about the same person share nothing. What to swap is found by
// the finder in @eido/schemas that every other hiding uses too (ADR 0023).
//
// Masking lowers what a reader learns; it does not make mail anonymous. A person named only in
// the body, or a fact that identifies someone, stays. The ADR says so.

export type Masked = {
  texts: readonly string[]
  /**
   * Puts the originals back in reply text. A label this request did not make is left as it is, and
   * so is one inside a web or mail address: a link with the original in it would tell it to whoever
   * runs the site.
   */
  restore: (text: string) => string
}

type LabelKind =
  | "LINK"
  | "EMAIL"
  | "PHONE"
  | "NUMBER"
  | "CODE"
  | "ADDRESS"
  | "PERSON"
  | "AMOUNT"
  | "DATE"
  | "OTHER"

/** What a live request leaves readable; the content eval also measures the masking with it. */
export type HideOptions = { amounts?: boolean; dates?: boolean }

const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ"
const LABEL_LENGTH = 6
/**
 * A label, with its kind as the first group. Its length is fixed, so it is found even where the
 * text goes on without a space: a@example.invalid(555) 010-0100 leaves two labels in a row. A
 * reply may write DATE_PERSON_ABCDEF, where the label is PERSON_ABCDEF.
 */
export const LABEL =
  /(LINK|EMAIL|PHONE|NUMBER|CODE|ADDRESS|PERSON|AMOUNT|DATE|OTHER)_(?!(?:NUMBER|PERSON|AMOUNT)_)[A-Z]{6}/g

const KINDS: Readonly<Record<PrivateLabel, LabelKind>> = {
  link: "LINK",
  email: "EMAIL",
  phone: "PHONE",
  address: "ADDRESS",
  number: "NUMBER",
  code: "CODE",
  name: "PERSON",
  amount: "AMOUNT",
  date: "DATE",
  other: "OTHER",
}

/**
 * Every kind that holds something with a label. Passwords and sign-in codes always go. Amounts are
 * among them although they stay readable, since the digits of a hidden amount count as a number.
 */
const HIDE: readonly AccessHide[] = [
  "numbers",
  "amounts",
  "contact",
  "people",
  "sensitive",
]

/** How far before a label an address is looked for. One that has not ended by then is one. */
const REACH = 2_000
const STARTS_ADDRESS =
  /[:/\\][/\\]|\bwww\.|\b(?:mailto|tel|sms|data|javascript|https?|ftp|facetime|whatsapp):|\p{L}\.\p{L}{2,24}(?::\d{1,5})?[/?#\\]|LINK_[A-Z]{6}/iu
/** An address in quotes or brackets, where it can hold spaces. */
const OPENS_ADDRESS =
  /["'<(]\s{0,20}(?:[a-z][a-z0-9+.-]{1,20}:[/\\]|[/\\]{2}|www\.|LINK_[A-Z]{6})/giu
const CLOSES: Readonly<Record<string, string>> = { "<": ">", "(": ")" }
/** What makes an address of the label before it: "@x.example", ".x.example", but not ".pdf". */
const GOES_ON =
  /^(?:@[\p{L}\p{N}[]|:[/\\]|\.(?!(?:pdf|docx?|xlsx?|jpe?g|png|txt|csv|ics)\b)(?:[a-z]{2}|[\p{L}\p{N}-]{1,63}\.\p{L}{2}))/u

/** Whether the label between these two places stands in a web or mail address. */
function inAddress(text: string, from: number, to: number): boolean {
  const before = text.slice(Math.max(0, from - REACH), from)
  const after = text.slice(to, to + 80)
  let start = before.length
  while (start > 0 && !/[\s<>"']/u.test(before.charAt(start - 1))) start--
  const word = before.slice(start)
  // "mailto:" and one address is that address whole.
  const own = /(?<![^([])(?:mailto|tel):$/iu.exec(word)
  if (
    own !== null &&
    !/^[?&,@.\w]/u.test(after) &&
    !STARTS_ADDRESS.test(word.slice(0, own.index))
  )
    return false
  if (word.length === REACH || STARTS_ADDRESS.test(word) || GOES_ON.test(after))
    return true
  const opened = [...before.matchAll(OPENS_ADDRESS)].at(-1)
  if (opened === undefined) return false
  const sign = opened[0].charAt(0)
  return !before
    .slice(opened.index + opened[0].length)
    .includes(CLOSES[sign] ?? sign)
}

/**
 * Masks every text with one shared table, so the same value gets the same label throughout. The
 * texts are parts of one thing: a password that one of them gives away goes from all of them.
 * Amounts and dates stay readable unless `hide` asks for them.
 */
export function maskTexts(
  texts: readonly string[],
  names: readonly string[],
  patterns: SensitivityPatterns,
  {
    hide = {},
    random = randomInt,
  }: { hide?: HideOptions; random?: (max: number) => number } = {}
): Masked {
  const labels = new Map<string, string>()
  const originals = new Map<string, string>()

  const newLabel = (kind: LabelKind): string => {
    for (;;) {
      const letters = Array.from(
        { length: LABEL_LENGTH },
        () => LETTERS[random(LETTERS.length)] ?? "X"
      ).join("")
      const label = `${kind}_${letters}`
      // A label the mail itself holds would be "restored" to something it never stood for.
      if (!originals.has(label) && !texts.some((text) => text.includes(label)))
        return label
    }
  }
  const labelFor = (kind: LabelKind, value: string): string => {
    const known = labels.get(value)
    if (known !== undefined) return known
    const label = newLabel(kind)
    labels.set(value, label)
    originals.set(label, value)
    return label
  }

  const figures: Pick<MaskOptions, "hide" | "label"> = {
    hide: hide.dates === true ? [...HIDE, "when"] : HIDE,
    label: [
      ...(hide.amounts === true ? (["amount"] as const) : []),
      ...(hide.dates === true ? (["date"] as const) : []),
    ],
  }

  const item = texts.map((text) => ({ text }))

  // Only what the finder has whole gets a label. Its guesses stay: a summary needs the words, and
  // a part of a thing could not be put back in its place.
  const mask = (text: string): string => {
    const { stretches } = findPrivate(text, {
      ...figures,
      names,
      terms: {},
      patterns,
      item,
      secretsFirst: true,
    })
    let out = ""
    let read = 0
    for (const stretch of stretches) {
      if (stretch.label === undefined) continue
      const { at, value } = stretch.given ?? stretch
      const from = Math.max(at, read)
      const to = at + value.length
      if (from >= to) continue
      out +=
        text.slice(read, from) +
        labelFor(KINDS[stretch.label], text.slice(from, to))
      read = to
    }
    return out + text.slice(read)
  }

  const masked = texts.map(mask)
  return {
    texts: masked,
    restore: (text) =>
      text.replace(LABEL, (label, _kind, at: number) => {
        const original = originals.get(label)
        return original === undefined || inAddress(text, at, at + label.length)
          ? label
          : original
      }),
  }
}

/**
 * Puts the originals back in a reply that should be JSON: inside each string value, so a quote or
 * a backslash in an original cannot break or extend the JSON. Keys are left alone. A reply that is
 * not JSON is restored as text; core refuses it and answers locally.
 */
export function restoreJson(text: string, restore: Masked["restore"]): string {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return restore(text)
  }
  return JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "string" ? restore(entry) : entry
  )
}
