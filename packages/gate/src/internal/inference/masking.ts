import { randomInt } from "node:crypto"
import type { SensitivityPatterns } from "../sensitivity"

// Masking for the one kind of mail that may leave the Mac (ADR 0012, Lumo amendment). Links,
// addresses, phone numbers, long numbers, codes, street addresses and the names of the people on
// the thread are swapped for labels before the request is built, and swapped back in the reply.
// The table lives in one closure for one request: it is never stored, logged or returned, and the
// labels are random, so two requests about the same person share nothing.
//
// Masking lowers what a reader learns; it does not make mail anonymous. A person named only in
// the body, or a fact that identifies someone, stays. The ADR says so.

export type Masked = {
  texts: readonly string[]
  /** Puts the originals back in reply text. A label this request did not make is left as it is. */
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
  | "OTHER"

const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ"
const LABEL_LENGTH = 6
const LABEL =
  /\b(?:LINK|EMAIL|PHONE|NUMBER|CODE|ADDRESS|PERSON|OTHER)_[A-Z]{6}\b/g

// The patterns are shared with the remote assistant's redaction (assistant/redact.ts).
export const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"']+/giu
export const EMAIL = /[^\s<>()[\]"',;:&]+@[^\s<>()[\]"',;:&]+/gu
export const INTERNATIONAL_PHONE = /\+\d[\d\s().-]{6,}\d/g
export const STREET =
  /\b\d{1,6}\s+(?:[\p{Lu}\d][\p{L}\d.'’-]*\s+){1,4}(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|place|pl|way|highway|hwy|terrace|parkway|pkwy|circle)\b\.?/giu
/** Capitals and digits together, as in a booking or tracking code. */
export const CODE =
  /\b(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9][A-Z0-9-]{4,}\b/g
export const LONG_NUMBER = /\b\d{5,}\b/g

/** The label for a pattern of the owner's sensitivity config, by the names the shipped one uses. */
export const PATTERN_KINDS: Readonly<Record<string, LabelKind>> = {
  email: "EMAIL",
  phone: "PHONE",
  longDigits: "NUMBER",
}

/** Words that open or close an organisation's name and would mask ordinary prose. */
const COMMON = new Set([
  "a",
  "an",
  "and",
  "at",
  "by",
  "for",
  "from",
  "in",
  "of",
  "on",
  "or",
  "the",
  "to",
  "via",
  "with",
])

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const whole = (body: string, flags: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, flags)

/**
 * The patterns that find one person's name: the full name in any case, then each part of it where
 * it is written as a name (capitalised or in capitals), so "Will" is masked and "will" is not.
 */
function namePatterns(name: string): RegExp[] {
  const clean = name.normalize("NFKC").trim()
  const parts = clean
    .split(/[^\p{L}\p{M}\p{N}'’-]+/u)
    .filter((part) => [...part].length >= 2)
  if (parts.length === 0) return []
  const full = whole(parts.map(escapeRegex).join("[\\s,.]+"), "giu")
  const single = parts
    .filter((part) => !COMMON.has(part.toLowerCase()))
    .flatMap((part) => {
      const [first = "", ...rest] = [...part]
      const tail = rest.join("")
      const forms = new Set([
        first.toUpperCase() + tail,
        first.toUpperCase() + tail.toLowerCase(),
        part.toUpperCase(),
      ])
      return [...forms].map((form) => whole(escapeRegex(form), "gu"))
    })
  return parts.length === 1 ? single : [full, ...single]
}

/** Masks every text with one shared table, so the same value gets the same label throughout. */
export function maskTexts(
  texts: readonly string[],
  names: readonly string[],
  patterns: SensitivityPatterns,
  random: (max: number) => number = randomInt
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

  const steps: { kind: LabelKind; pattern: RegExp }[] = [
    { kind: "LINK", pattern: LINK },
    { kind: "EMAIL", pattern: EMAIL },
    ...[...names]
      .sort((a, b) => b.length - a.length)
      .flatMap(namePatterns)
      .map((pattern) => ({ kind: "PERSON" as const, pattern })),
    { kind: "ADDRESS", pattern: STREET },
    { kind: "PHONE", pattern: INTERNATIONAL_PHONE },
    ...Object.entries(patterns).flatMap(([name, source]) => {
      try {
        const pattern = new RegExp(source, "gi")
        return [{ kind: PATTERN_KINDS[name] ?? "OTHER", pattern }]
      } catch {
        // The sensitivity check ignores a malformed pattern the same way.
        return []
      }
    }),
    { kind: "CODE", pattern: CODE },
    { kind: "NUMBER", pattern: LONG_NUMBER },
  ]

  /** Replaces matches outside the labels already placed, so a label is never masked again. */
  const apply = (text: string, kind: LabelKind, pattern: RegExp): string => {
    let out = ""
    let at = 0
    const mask = (piece: string) =>
      piece.replace(pattern, (match) =>
        match === "" ? match : labelFor(kind, match)
      )
    for (const found of text.matchAll(LABEL)) {
      if (!originals.has(found[0])) continue
      out += mask(text.slice(at, found.index)) + found[0]
      at = found.index + found[0].length
    }
    return out + mask(text.slice(at))
  }

  const masked = texts.map((text) =>
    steps.reduce(
      (current, { kind, pattern }) => apply(current, kind, pattern),
      text
    )
  )
  return {
    texts: masked,
    restore: (text) =>
      text.replace(LABEL, (label) => originals.get(label) ?? label),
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
