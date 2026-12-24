import type {
  GateCleanDetail,
  GateCleanItem,
  GateCleanOpen,
  GateCleanPiece,
  GateCleanType,
} from "../generated/types"

// Stand-ins that can find their way back. A cleaned text gets three random letters, and they go
// inside each of its stand-ins ("[Person WXV1]"), so an answer pasted days later names the text it
// belongs to. Nothing here stores or logs anything: the caller passes the tables in.

/** Consonants without L and Y: no words, and nothing that reads as a digit. */
const ALPHABET = "BCDFGHJKMNPQRSTVWXZ"

/** How many letters differ. Two texts always differ in two, so one slip never names another. */
export function lettersApart(a: string, b: string): number {
  return [...a].filter((letter, index) => letter !== b[index]).length
}

/** Three letters that `taken` leaves free, or undefined when none are. `pick(n)` is a random integer below n. */
export function newLetters(
  taken: readonly string[],
  text: string,
  pick: (below: number) => number
): string | undefined {
  const upper = text.toUpperCase()
  const free: string[] = []
  for (const a of ALPHABET)
    for (const b of ALPHABET)
      for (const c of ALPHABET) {
        const letters = a + b + c
        if (
          !upper.includes(letters) &&
          taken.every((other) => lettersApart(letters, other) > 1)
        )
          free.push(letters)
      }
  return free.length === 0 ? undefined : free[pick(free.length)]
}

export const standIn = (
  type: GateCleanType,
  letters: string,
  n: number
): string => `[${type} ${letters}${String(n)}]`

export const PASSWORD_REMOVED = "[password removed]"

type Hides = (detail: GateCleanDetail) => boolean

/** Details with their places, without the ones inside a sentence that is hidden whole. */
function shownSpans(details: readonly GateCleanDetail[], hides: Hides) {
  const spans = details
    .filter(hides)
    .flatMap((detail) => detail.spans.map((span) => ({ detail, ...span })))
    .sort((x, y) => x.from - y.from || y.to - x.to)
  let at = 0
  return spans.filter((span) => {
    if (span.from < at) return false
    at = span.to
    return true
  })
}

/** The text to share: each hidden detail replaced by its stand-in. */
export function cleanText(
  raw: string,
  details: readonly GateCleanDetail[],
  letters: string,
  hides: Hides
): string {
  let out = ""
  let at = 0
  for (const { detail, from, to } of shownSpans(details, hides)) {
    out += raw.slice(at, from)
    out +=
      detail.kind === "secret"
        ? PASSWORD_REMOVED
        : standIn(detail.type, letters, detail.n)
    at = to
  }
  return out + raw.slice(at)
}

/** What the way back holds: only the stand-ins that are in the clean text, and never a password. */
export function cleanItems(
  details: readonly GateCleanDetail[],
  hides: Hides
): GateCleanItem[] {
  const used = new Set(shownSpans(details, hides).map((span) => span.detail))
  return details
    .filter((detail) => used.has(detail) && detail.kind !== "secret")
    .map(({ n, type, value }) => ({ n, type, value }))
}

const TYPES: readonly GateCleanType[] = [
  "Person",
  "Company",
  "Amount",
  "Date",
  "Place",
  "Account",
  "Number",
  "Email",
  "Phone",
  "Address",
  "Link",
  "Private sentence",
  "Detail",
]
const TYPE = TYPES.join("|")
const LETTERS = `[${ALPHABET}]{3}`
/** A link with everything in it, a bracket, a stand-in that lost its brackets, or an amount. */
const TOKEN = new RegExp(
  `((?:[a-z][a-z0-9+.-]*:\\/\\/|www\\.|mailto:|(?<![\\p{L}\\p{N}@])(?:[a-z0-9-]+\\.)+[a-z]{2,}[/?])(?:\\[[^\\]\\n]*\\]|[^\\s])+)|\\[([^\\[\\]\\n]{1,60})\\]|(?<![\\p{L}\\p{N}])((?:(?:${TYPE})[ -]?)?${LETTERS}[ -]?\\d{1,4})(?![\\p{L}\\p{N}])|([$\\u20AC\\u00A3] ?\\d[\\d,]*(?:\\.\\d+)?)`,
  "giu"
)
const STAND_IN = new RegExp(
  `^(?:(${TYPE})[ -]*)?(?:(${LETTERS})[ -]*)?(\\d{1,4})$`,
  "iu"
)
const LETTERS_LEFT = new RegExp(
  `(?:^|[^\\p{L}])(${LETTERS})[ -]?(\\d{1,4})(?!\\d)`,
  "iu"
)

export type CleanTable = {
  letters: string
  items: readonly GateCleanItem[]
}
export type RestoredText = {
  pieces: GateCleanPiece[]
  /** The tables that stand-ins named, and how many details came back from each. */
  found: { letters: string; back: number }[]
  /** Deleted tables that stand-ins named. */
  gone: string[]
  unused: string[]
  pick: boolean
}
type Said = { type: string; letters: string; n: number }

function readStandIn(raw: string): Said | undefined {
  const match = STAND_IN.exec(raw.trim())
  if (match === null) return undefined
  const [, type = "", letters = "", n = ""] = match
  if (type === "" && letters === "") return undefined
  return {
    type: type.toLowerCase(),
    letters: letters.toUpperCase(),
    n: Number(n),
  }
}

/**
 * Puts the real details back into an answer. A stand-in comes back only when its letters, its
 * number and its kind all fit one table. A near miss is offered and never applied, what no table
 * knows stays as it came, and nothing is ever put inside a link, where opening it would send the
 * detail to someone else's site.
 */
export function restoreText(
  answer: string,
  tables: readonly CleanTable[],
  gone: readonly string[],
  options: { picked?: string; open?: Pick<GateCleanOpen, "letters" | "shared"> }
): RestoredText {
  const byLetters = new Map(
    tables.map((table) => [
      table.letters,
      new Map(table.items.map((item) => [item.n, item])),
    ])
  )
  const deleted = new Set(gone)
  const matches = [...answer.matchAll(TOKEN)].map((match) => {
    const [raw, link, bracket, bare, amount] = match
    const said =
      link !== undefined || amount !== undefined
        ? undefined
        : readStandIn(bracket ?? bare ?? "")
    return { at: match.index, raw, link, bracket, bare, amount, said }
  })

  // First which texts the answer names: a stand-in without letters can only be a guess at those.
  const back = new Map<string, number>()
  const goneSeen = new Set<string>()
  for (const { said } of matches) {
    if (said === undefined || said.letters === "") continue
    if (byLetters.get(said.letters)?.has(said.n) === true)
      back.set(said.letters, 0)
    else if (deleted.has(said.letters)) goneSeen.add(said.letters)
  }
  const [first] = back.keys()
  const guess =
    options.picked !== undefined && byLetters.has(options.picked)
      ? options.picked
      : back.size === 1 && goneSeen.size === 0
        ? first
        : undefined
  const shared =
    options.open !== undefined &&
    back.size === 1 &&
    back.has(options.open.letters)
      ? options.open.shared
      : undefined

  const used = new Set<string>()
  const pieces: GateCleanPiece[] = []
  const plain = (raw: string) => {
    if (raw !== "") pieces.push({ kind: "text", raw, text: raw })
  }
  const left = (raw: string, why: GateCleanPiece["why"] & string) =>
    pieces.push({ kind: "left", raw, text: raw, why })
  const put = (raw: string, letters: string, item: GateCleanItem) => {
    back.set(letters, (back.get(letters) ?? 0) + 1)
    used.add(`${letters}${String(item.n)}`)
    pieces.push({ kind: "back", raw, text: item.value })
  }
  const ask = (raw: string, letters: string, item: GateCleanItem) =>
    pieces.push({
      kind: "ask",
      raw,
      text: item.value,
      standIn: standIn(item.type, letters, item.n),
    })

  let at = 0
  for (const { at: from, raw, link, bracket, bare, amount, said } of matches) {
    plain(answer.slice(at, from))
    at = from + raw.length
    if (link !== undefined) {
      const holds = [...link.matchAll(/\[([^\]\n]{1,60})\]/gu)].some(
        (match) => readStandIn(match[1] ?? "") !== undefined
      )
      if (holds) left(raw, "link")
      else plain(raw)
    } else if (amount !== undefined) {
      if (shared === undefined || shared.includes(amount)) plain(raw)
      else left(raw, "figure")
    } else if (said === undefined) {
      // The kind got garbled but the letters and the number are there: ask.
      const [, letters = "", n = ""] = LETTERS_LEFT.exec(bracket ?? "") ?? []
      const item = byLetters.get(letters.toUpperCase())?.get(Number(n))
      if (item !== undefined) ask(raw, letters.toUpperCase(), item)
      else plain(raw)
    } else if (byLetters.has(said.letters)) {
      const item = byLetters.get(said.letters)?.get(said.n)
      if (item === undefined) left(raw, "unknown")
      else if (said.type !== "" && said.type !== item.type.toLowerCase())
        ask(raw, said.letters, item)
      else put(raw, said.letters, item)
    } else if (deleted.has(said.letters)) left(raw, "gone")
    else if (said.letters !== "") {
      const near = [...byLetters].flatMap(([letters, items]) => {
        const item = items.get(said.n)
        return item !== undefined &&
          lettersApart(letters, said.letters) === 1 &&
          (said.type === "" || said.type === item.type.toLowerCase())
          ? [{ letters, item }]
          : []
      })
      const [only] = near
      if (only !== undefined && near.length === 1)
        ask(raw, only.letters, only.item)
      else if (bare !== undefined && said.type === "") plain(raw)
      else left(raw, "unknown")
    } else {
      const item =
        guess === undefined ? undefined : byLetters.get(guess)?.get(said.n)
      if (
        guess === undefined ||
        item === undefined ||
        item.type.toLowerCase() !== said.type
      )
        left(raw, "unknown")
      else if (guess === options.picked) put(raw, guess, item)
      else ask(raw, guess, item)
    }
  }
  plain(answer.slice(at))

  return {
    pieces: joined(pieces),
    found: [...back].map(([letters, count]) => ({ letters, back: count })),
    gone: [...goneSeen],
    unused: [...back.keys()].flatMap((letters) =>
      [...(byLetters.get(letters)?.values() ?? [])]
        .filter((item) => !used.has(`${letters}${String(item.n)}`))
        .map((item) => item.value)
    ),
    pick:
      back.size === 0 &&
      goneSeen.size === 0 &&
      matches.some(({ said }) => said !== undefined && said.letters === ""),
  }
}

/** Neighbouring stretches of plain text as one. */
function joined(pieces: readonly GateCleanPiece[]): GateCleanPiece[] {
  const out: GateCleanPiece[] = []
  for (const piece of pieces) {
    const last = out.at(-1)
    if (piece.kind === "text" && last?.kind === "text")
      out[out.length - 1] = {
        kind: "text",
        raw: last.raw + piece.raw,
        text: last.text + piece.text,
      }
    else out.push(piece)
  }
  return out
}
