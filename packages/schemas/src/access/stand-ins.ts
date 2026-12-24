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

/**
 * Details with their places, without the ones inside a sentence that is hidden whole. One that
 * sticks out of another keeps the part that does: a hidden detail never comes through in part.
 */
function shownSpans(details: readonly GateCleanDetail[], hides: Hides) {
  const spans = details
    .filter(hides)
    .flatMap((detail) => detail.spans.map((span) => ({ detail, ...span })))
    .sort((x, y) => x.from - y.from || y.to - x.to)
  let at = 0
  return spans.flatMap((span) => {
    if (span.to <= at) return []
    const from = Math.max(span.from, at)
    at = span.to
    return [{ ...span, from }]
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
/** A bracket, a stand-in that lost its brackets, or an amount. */
const TOKEN = new RegExp(
  `\\[([^\\[\\]\\n]{1,60})\\]|(?<![\\p{L}\\p{N}])((?:(?:${TYPE})[ -]?)?${LETTERS}[ -]?\\d{1,4})(?![\\p{L}\\p{N}])|([$\\u20AC\\u00A3] ?\\d[\\d,]{0,20}(?:\\.\\d{1,6})?)`,
  "giu"
)
const STAND_IN = new RegExp(
  `^(?:(${TYPE})[ -]{0,4})?(?:(${LETTERS})[ -]{0,4})?(\\d{1,4})$`,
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
  /** The text the answer belongs to, and how many details came back from it. */
  found: { letters: string; back: number }[]
  /** Other saved texts that stand-ins name. Nothing comes back from them until the owner says so. */
  others: string[]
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

type Token = {
  from: number
  to: number
  raw: string
  /** Written without brackets. */
  bare: boolean
  amount: boolean
  said: Said | undefined
}

const tokensIn = (answer: string): Token[] =>
  [...answer.matchAll(TOKEN)].map((match) => {
    const [raw, bracket, bare, amount] = match
    return {
      from: match.index,
      to: match.index + raw.length,
      raw,
      bare: bare !== undefined,
      amount: amount !== undefined,
      said:
        amount === undefined ? readStandIn(bracket ?? bare ?? "") : undefined,
    }
  })

/** How far a run without spaces is read. A longer one is taken for an address. */
const RUN = 2_000
const SCHEME =
  /(?:^|[^\p{L}\p{N}])(?:tel|sms|mailto|data|javascript|vbscript|blob|file|facetime(?:-audio)?|callto|skype|whatsapp|tg|sips?|xmpp|matrix|magnet|intent|geo|maps|shortcuts|view-source):/iu
const HIDDEN = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/gu
const plainForm = (text: string) =>
  text.normalize("NFKC").replace(HIDDEN, "").replaceAll("\u3002", ".")

/** What stands against a stand-in, up to the next space. A stand-in beside it counts as solid. */
function runAround(
  answer: string,
  tokens: readonly Token[],
  index: number,
  step: -1 | 1
): string | undefined {
  let run = ""
  let next = index + step
  const token = tokens[index]
  let at = (step === 1 ? token?.to : token?.from) ?? 0
  for (;;) {
    if (run.length > RUN) return undefined
    const other = tokens[next]
    if (other !== undefined && at === (step === 1 ? other.from : other.to)) {
      at = step === 1 ? other.to : other.from
      next += step
      continue
    }
    const char = answer.charAt(step === 1 ? at : at - 1)
    if (char === "" || /\s/u.test(char)) return run
    run = step === 1 ? run + char : char + run
    at += step
  }
}

/**
 * Whether text written against a stand-in makes an address of it. A real detail put there would
 * go to whoever owns the address as soon as an app shows or opens it.
 */
function makesAddress(before: string, after: string): boolean {
  const left = plainForm(before)
  const right = plainForm(after).replace(/[.,;:!?)\]}"'*_~\u2019\u201D]+$/u, "")
  const both = `${left} ${right}`
  return (
    /[\\@#]/u.test(both.replace(/^[(["'*_#@]+/u, "")) ||
    /%[0-9A-F]{2}/iu.test(both) ||
    /:\/\//u.test(both) ||
    SCHEME.test(left) ||
    /\?\S/u.test(both) ||
    /^\s*\?/u.test(right) ||
    // "a/b" with anything written beside the slash, but not two stand-ins with a slash between.
    (both.includes("/") && HAS_LETTER.test(both)) ||
    // "evil.example" and "1.2.3.4": a dot with a letter or a digit after it.
    /[\p{L}\p{N}]\.[\p{L}\p{N}]/u.test(left) ||
    /^\.[\p{L}\p{N}]|[\p{L}\p{N}]\.\p{L}/u.test(right)
  )
}
const HAS_LETTER = /[\p{L}\p{N}]/u
const ADDRESS_INSIDE = /[:/\\]|\.\p{L}/u

/** Stretches that a Markdown or web page reader takes as one address or tag, spaces included. */
function addressZones(answer: string): { from: number; to: number }[] {
  const zones: { from: number; to: number }[] = []
  let to = 0
  for (const open of answer.matchAll(/<(?=[^\s<])|\]\s{0,3}\(/gu)) {
    if (open.index < to) continue
    const tag = open[0] === "<"
    const start = open.index + open[0].length
    const close = answer.indexOf(tag ? ">" : ")", start)
    if (close === -1) continue
    if (tag && !ADDRESS_INSIDE.test(plainForm(answer.slice(start, close))))
      continue
    to = close
    zones.push({ from: open.index, to })
  }
  return zones
}

/**
 * Puts the real details back into an answer. A stand-in comes back only when its letters, its
 * number and its kind all fit the one text the answer belongs to. A near miss is offered and never
 * applied, another text's details wait for the owner's word, what no table knows stays as it came,
 * and nothing is ever put into an address.
 */
export function restoreText(
  answer: string,
  tables: readonly CleanTable[],
  gone: readonly string[],
  options: {
    picked?: string
    /** Other texts whose details the owner said may come back too. */
    also?: readonly string[]
    open?: Pick<GateCleanOpen, "letters" | "shared">
  }
): RestoredText {
  const byLetters = new Map(
    tables.map((table) => [
      table.letters,
      new Map(table.items.map((item) => [item.n, item])),
    ])
  )
  const deleted = new Set(gone)
  const tokens = tokensIn(answer)
  const zones = addressZones(answer)
  let zone = 0
  const inAddress = tokens.map(({ from, amount }, index) => {
    while ((zones[zone]?.to ?? Infinity) <= from) zone++
    if ((zones[zone]?.from ?? Infinity) < from) return true
    if (amount) return false
    const before = runAround(answer, tokens, index, -1)
    const after = runAround(answer, tokens, index, 1)
    return (
      before === undefined || after === undefined || makesAddress(before, after)
    )
  })

  // First which texts the answer names, and how often.
  const named = new Map<string, number>()
  const goneSeen = new Set<string>()
  for (const { said } of tokens) {
    if (said === undefined || said.letters === "") continue
    if (byLetters.get(said.letters)?.has(said.n) === true)
      named.set(said.letters, (named.get(said.letters) ?? 0) + 1)
    else if (deleted.has(said.letters)) goneSeen.add(said.letters)
  }
  const { picked, open } = options
  const [most] = [...named].sort((a, b) => b[1] - a[1])
  const own =
    picked !== undefined && byLetters.has(picked)
      ? picked
      : open !== undefined && named.has(open.letters)
        ? open.letters
        : most?.[0]
  const allowed = new Set([
    ...(own === undefined ? [] : [own]),
    ...(options.also ?? []),
  ])
  // A stand-in without letters can only be a guess, and only when one text is in question.
  const guess =
    own !== undefined &&
    (own === picked || (named.size === 1 && goneSeen.size === 0))
      ? own
      : undefined
  const figures =
    open !== undefined && own === open.letters
      ? new Set(
          tokensIn(open.shared)
            .filter(({ amount }) => amount)
            .map(({ raw }) => raw.replace(/\s/gu, ""))
        )
      : undefined

  const back = new Map<string, number>(own === undefined ? [] : [[own, 0]])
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
  const ask = (raw: string, letters: string, item: GateCleanItem) => {
    // With no text named yet, a near miss is the only lead there is.
    if (own === undefined || allowed.has(letters))
      pieces.push({
        kind: "ask",
        raw,
        text: item.value,
        standIn: standIn(item.type, letters, item.n),
      })
    else left(raw, "other")
  }

  let at = 0
  tokens.forEach(({ from, to, raw, bare, amount, said }, index) => {
    plain(answer.slice(at, from))
    at = to
    if (amount) {
      if (figures === undefined || figures.has(raw.replace(/\s/gu, "")))
        plain(raw)
      else left(raw, "figure")
      return
    }
    // The kind got garbled but the letters and the number are there: ask.
    const [, lost = "", lostN = ""] =
      said === undefined ? (LETTERS_LEFT.exec(raw) ?? []) : []
    const garbled = byLetters.get(lost.toUpperCase())?.get(Number(lostN))
    if (said === undefined && garbled === undefined) plain(raw)
    else if (inAddress[index] === true) left(raw, "link")
    else if (said === undefined) {
      if (garbled !== undefined) ask(raw, lost.toUpperCase(), garbled)
    } else if (byLetters.has(said.letters)) {
      const item = byLetters.get(said.letters)?.get(said.n)
      if (item === undefined) left(raw, "unknown")
      else if (said.type !== "" && said.type !== item.type.toLowerCase())
        ask(raw, said.letters, item)
      else if (allowed.has(said.letters)) put(raw, said.letters, item)
      else left(raw, "other")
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
      else if (bare && said.type === "") plain(raw)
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
      else if (guess === picked) put(raw, guess, item)
      else ask(raw, guess, item)
    }
  })
  plain(answer.slice(at))

  return {
    pieces: joined(pieces),
    found: [...back].map(([letters, count]) => ({ letters, back: count })),
    others: [...named.keys()].filter((letters) => !allowed.has(letters)),
    gone: [...goneSeen],
    unused:
      own === undefined
        ? []
        : [...(byLetters.get(own)?.values() ?? [])]
            .filter((item) => !used.has(`${own}${String(item.n)}`))
            .map((item) => item.value),
    pick:
      named.size === 0 &&
      goneSeen.size === 0 &&
      picked === undefined &&
      tokens.some(({ said }) => said !== undefined && said.letters === ""),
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
