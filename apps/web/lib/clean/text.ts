import type { AccessHide, GateCleanDetail, GateCleanItem } from "@eido/schemas"

// What the cleaner's screen works out on its own: which details the dial hides, how the text
// splits into words and details, and the words for each stop.

/** The stops, from the least hidden to the most. A stop is a hundred on the dial. */
export const STOPS: readonly { kind: AccessHide | "none"; name: string }[] = [
  { kind: "none", name: "Passwords" },
  { kind: "numbers", name: "Numbers" },
  { kind: "sensitive", name: "Sensitive" },
  { kind: "contact", name: "Contacts" },
  { kind: "amounts", name: "Amounts" },
  { kind: "people", name: "People" },
  { kind: "when", name: "Places, dates" },
]
export const STOP = 100

export const nearestStop = (dial: number): number =>
  Math.round(dial / STOP) * STOP

export type Overrides = ReadonlyMap<number, boolean>

/** Whether a detail is hidden: by the dial, unless the owner tapped it. A password always is. */
export const hidesAt =
  (dial: number, overrides: Overrides) =>
  (detail: GateCleanDetail): boolean =>
    detail.kind === "secret" || (overrides.get(detail.n) ?? dial >= detail.at)

/** The details as the gate takes them back: their numbers and values, without passwords. */
export const itemsOf = (details: readonly GateCleanDetail[]): GateCleanItem[] =>
  details
    .filter((detail) => detail.kind !== "secret")
    .map(({ n, type, value }) => ({ n, type, value }))

export type TextNode =
  | { kind: "plain"; from: number; to: number }
  | { kind: "detail"; from: number; to: number; detail: GateCleanDetail }
  | {
      kind: "sentence"
      from: number
      to: number
      detail: GateCleanDetail
      inside: TextNode[]
    }

type Placed = { from: number; to: number; detail: GateCleanDetail }

function split(
  from: number,
  to: number,
  placed: readonly Placed[]
): TextNode[] {
  const nodes: TextNode[] = []
  let at = from
  const plainTo = (end: number) => {
    if (end > at) nodes.push({ kind: "plain", from: at, to: end })
  }
  for (const [index, one] of placed.entries()) {
    if (one.from < at || one.to > to) continue
    plainTo(one.from)
    if (one.detail.kind === "sensitive")
      nodes.push({
        kind: "sentence",
        ...one,
        inside: split(
          one.from,
          one.to,
          placed.slice(index + 1).filter((other) => other.to <= one.to)
        ),
      })
    else nodes.push({ kind: "detail", ...one })
    at = one.to
  }
  plainTo(to)
  return nodes
}

/** The text as words and details in order; a sensitive sentence holds the details inside it. */
export function textNodes(
  text: string,
  details: readonly GateCleanDetail[]
): TextNode[] {
  const placed = details
    .flatMap((detail) => detail.spans.map((span) => ({ ...span, detail })))
    .sort((a, b) => a.from - b.from || b.to - a.to)
  return split(0, text.length, placed)
}

/** The word around a place in the text, without the punctuation at its ends. */
export function wordAt(text: string, at: number): string | undefined {
  const before = /[^\s]*$/u.exec(text.slice(0, at))?.[0] ?? ""
  const after = /^[^\s]*/u.exec(text.slice(at))?.[0] ?? ""
  const word = (before + after).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
  return word === "" ? undefined : word
}

/** A saved text's day, as "today", "yesterday" or the date. */
export function dayOf(iso: string, now: Date): string {
  const date = new Date(iso)
  const midnight = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const days = Math.round((midnight(now) - midnight(date)) / 86_400_000)
  if (days === 0) return "today"
  if (days === 1) return "yesterday"
  if (days === -1) return "tomorrow"
  return date.toLocaleDateString(undefined, { month: "long", day: "numeric" })
}

export const titleOf = (preview: readonly string[], count: number): string =>
  preview.length === 0
    ? count === 0
      ? "A saved text"
      : "A private sentence"
    : preview.join(", ") + (count > preview.length ? " and more" : "")
