import type {
  AccessHide,
  GateCleanDetail,
  GateCleanItem,
  GateCleanName,
  GateCleanType,
} from "../generated/types"
import { privatePlaces } from "./mask"
import { titleSecrets, trimmed } from "./details-title"
import type { MaskOptions } from "./mask"
import { isFirstName, isOrdinary } from "./mask-words"

// The text cleaner's details: every private detail of a text once, with a kind, the word its
// stand-in uses, its places in the text, and its place on the dial. What counts as a detail is
// `privatePlaces`, the same finder the access rules mask with; this file settles overlaps, joins
// "Dana" to "Dana Whitlock" and numbers them. It hides nothing: the dial only filters.

/** The kinds in the order the dial reaches them, most harmful first. */
export const CLEAN_KINDS: readonly AccessHide[] = [
  "numbers",
  "sensitive",
  "contact",
  "amounts",
  "people",
  "when",
]
/** The dial's far end. Each kind takes a hundred, and its details go one by one inside it. */
export const CLEAN_DIAL_MAX = CLEAN_KINDS.length * 100

export type CleanDetailOptions = {
  /** The owner's words for sensitive subjects, by subject. */
  terms: MaskOptions["terms"]
  /** The owner's own patterns for them. */
  flags?: MaskOptions["flags"]
  /** People, companies and places that the Mac's index and local model saw in this text. */
  names?: readonly GateCleanName[]
  /** Words the owner added. They are always hidden. */
  words?: readonly string[]
  /** Details already numbered for this text, so its stand-ins keep their numbers. */
  numbered?: readonly GateCleanItem[]
}

type Kind = GateCleanDetail["kind"]
type Piece = {
  kind: Kind
  type: GateCleanType
  from: number
  to: number
  rank: number
  /** Called a place only because of the word before it. */
  loose?: true
}

/** Capitalised words that start a sentence or are nobody's name. */
const NOT_PRIVATE = new Set(
  "the a an i i'm i'll i've i'd if is are was were can could should would will do does did has have had my our your his her their its this that these those there here it we you they he she what when where which who why how also and but or so then than please thanks thank hi hello hey dear best regards sincerely cheers yes no not in on at to for from with by after before once as of let just any all some one two both each every again still since while because maybe sorry sure yours love great good re fwd subject attached see call send ask tell pay look check note meet email text bring give take today tomorrow yesterday tonight next last english american internet christmas ok okay lunch dinner breakfast".split(
    " "
  )
)
const FIRM =
  /\b(?:inc|llc|ltd|gmbh|corp|co|company|group|bank|marina|clinic|hospital|university|college|studio|partners|services|insurance|agency|associates|club|store|shop|labs|supply|freight|yachts|restaurant|hotel|school)\.?$/iu
const RELATIVE =
  /^(?:mom|mum|mother|dad|father|wife|husband|partner|sister|brother|son|daughter|girlfriend|boyfriend|grandma|grandpa)$/iu
const TITLE = /^(?:dr|mr|mrs|ms|mx|prof|rev|judge|officer|aunt|uncle)$/iu
const ACCOUNT_WORD =
  /^(?:account|acct|card|policy|routing|iban|member|membership)\b/iu
const IBAN = /^[A-Z]{2}\d{2}[ ]?[A-Z0-9]{4}/u
const PLACE_BEFORE = /\b(?:in|at|near|outside|behind)\s$/iu
const STARTS_SENTENCE = /(?:^|[.!?\n]["')\]]{0,3}\s{0,4})$/u
const STARTS_CAPITAL = /^\p{Lu}/u
const DATE_WORD =
  /^(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|today|tonight|tomorrow|yesterday|this|next|last)/iu
const STREET =
  /\b(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|place|pl|way|highway|hwy|terrace|parkway|pkwy|circle|square|sq)\b|^p\.? ?o\.? box/iu
const HAS_WORD = /[\p{L}\p{N}]/u

const fold = (value: string) =>
  value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim()
const plainWord = (word: string) =>
  word
    .toLowerCase()
    .replaceAll("\u2019", "'")
    .replace(/[^\p{L}\p{N}']/gu, "")

/** A run of capitalised words without the ones that are nobody's name, one run per line. */
function nameRuns(raw: string, from: number, to: number): [number, number][] {
  const runs: [number, number][] = []
  for (const line of raw.slice(from, to).matchAll(/[^\n]+/gu)) {
    const words = [...line[0].matchAll(/[^\s,]+/gu)]
    const isName = (index: number) => {
      const word = words[index]?.[0]
      return word !== undefined && !NOT_PRIVATE.has(plainWord(word))
    }
    let first = 0
    let last = words.length - 1
    while (first <= last && !isName(first)) first++
    while (last >= first && !isName(last)) last--
    const start = words[first]
    const end = words[last]
    if (start === undefined || end === undefined || first > last) continue
    const at = from + line.index
    const [a, b] = trimmed(
      raw,
      at + start.index,
      at + end.index + end[0].length
    )
    const own = /['\u2019]s$/u.exec(raw.slice(a, b))?.[0].length ?? 0
    if (b - own > a) runs.push([a, b - own])
  }
  return runs
}

/** The word a stand-in uses for a detail the patterns found, and how surely it is that. */
function typed(
  raw: string,
  kind: AccessHide,
  from: number,
  to: number
): Piece[] {
  const [a, b] = trimmed(raw, from, to)
  if (b <= a) return []
  const value = raw.slice(a, b)
  const piece = (type: GateCleanType, rank: number, start = a): Piece[] => [
    { kind, type, from: start, to: b, rank },
  ]
  switch (kind) {
    case "contact":
      if (/@|\bat\b.*\bdot\b|[[({]\s*at\s*[\])}]/iu.test(value))
        return piece("Email", 2)
      if (raw.charAt(a - 1) === "@") return piece("Person", 2)
      if (/^(?:https?:|www\.)/iu.test(value)) return piece("Link", 2)
      if (STREET.test(value)) return piece("Address", 3)
      if (/^[a-z0-9-]+\./iu.test(value)) return piece("Link", 2)
      // "18 rue des Lilas", "97201-4120": an address or a postcode, which holds too few digits to call.
      return value.replace(/\D/gu, "").length < 7 ||
        /^\d{5}-\d{4}$/u.test(value)
        ? piece("Address", 3)
        : piece("Phone", 6)
    case "numbers": {
      // "account 4471 2290": the word stays, the number goes.
      const label =
        /^\p{L}[^\d]{0,60}?(?=[^\s\d]{0,40}\d)/u.exec(value)?.[0] ?? ""
      const labelled = /\s$/u.test(label) || /[:#]\s*$/u.test(label)
      if (labelled) {
        const [start] = trimmed(raw, a + label.length, b)
        return piece(ACCOUNT_WORD.test(value) ? "Account" : "Number", 4, start)
      }
      // A long number is a card or an account, though a piece of it reads as a phone number.
      const digits = value.replace(/\D/gu, "").length
      if (IBAN.test(value) || digits >= 12)
        return piece("Account", value.startsWith("+") ? 7 : 2)
      return piece("Number", 7)
    }
    case "amounts":
      return piece("Amount", 4)
    case "when":
      return STARTS_CAPITAL.test(value) && !DATE_WORD.test(value)
        ? nameRuns(raw, a, b).map(([start, end]) => ({
            kind,
            type: "Place" as const,
            from: start,
            to: end,
            rank: PLACE_BEFORE.test(raw.slice(Math.max(0, start - 12), start))
              ? 8.5
              : 10,
            loose: true as const,
          }))
        : piece("Date", 5)
    case "people":
      return nameRuns(raw, a, b).map(([start, end]) => ({
        kind,
        type: FIRM.test(raw.slice(start, end)) ? "Company" : "Person",
        from: start,
        to: end,
        rank: 9,
      }))
    case "sensitive":
      return piece("Private sentence", 0)
  }
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** More words than this in a row are no name. */
const MOST_WORDS = 12

type Word = { key: string; from: number; to: number }

/** A word as names are compared: no case, no accents, no look-alikes. */
const wordKey = (word: string) =>
  word.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
const wordsOf = (text: string): Word[] =>
  [...text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)].flatMap((match) => {
    const key = wordKey(match[0])
    return key === ""
      ? []
      : [{ key, from: match.index, to: match.index + match[0].length }]
  })

/**
 * Finds where values stand in a text as whole words, whatever their case, accents and punctuation.
 * The text is read once, so many names cost no more than one.
 */
function wordFinder(raw: string): (value: string) => [number, number][] {
  const words = wordsOf(raw)
  const at = new Map<string, number[]>()
  words.forEach(({ key }, index) => {
    const held = at.get(key)
    if (held === undefined) at.set(key, [index])
    else held.push(index)
  })
  /** Whether the next word belongs to the same name: a space or a sign apart, on the same line. */
  const beside = words.map((word, index) => {
    const next = words[index + 1]
    return (
      next !== undefined &&
      next.from - word.to <= 3 &&
      !raw.slice(word.to, next.from).includes("\n")
    )
  })
  return (value) => {
    const wanted = wordsOf(value).map(({ key }) => key)
    if (wanted.length === 0 || wanted.length > MOST_WORDS) return []
    // Looks where the rarest of the words stands, which for most names is nowhere.
    const places = wanted.map((key) => at.get(key) ?? [])
    const rarest = places.reduce((a, b) => (b.length < a.length ? b : a))
    const offset = places.indexOf(rarest)
    let last = -1
    return rarest.flatMap((place) => {
      const index = place - offset
      if (index < last) return []
      const fits = wanted.every(
        (key, i) =>
          words[index + i]?.key === key &&
          (i === 0 || beside[index + i - 1] === true)
      )
      const start = words[index]
      const end = words[index + wanted.length - 1]
      if (!fits || start === undefined || end === undefined) return []
      last = index + wanted.length
      return [[start.from, end.to]]
    })
  }
}

/**
 * Where the owner's own word stands: as a whole word, or inside one when it never stands alone,
 * as in a script that is written without spaces.
 */
function ownPlaces(
  raw: string,
  word: string,
  find: ReturnType<typeof wordFinder>
): [number, number][] {
  const whole = find(word)
  if (whole.length > 0) return whole
  return [...raw.matchAll(new RegExp(escape(word.trim()), "giu"))].map(
    (match) => [match.index, match.index + match[0].length]
  )
}

/** Words inside names that are no name of their own. */
const PARTICLE = /^(?:.{1,2}|van|von|del|der|den|dos|bin|ibn|the)$/u
/** A first name with an "s" that is another word. */
const OTHER_WORD = new Set([
  "jeans",
  "carols",
  "margaritas",
  "victors",
  "brads",
])

/** The words in the names of people, and those names run together, once each. */
function namesApart(names: readonly GateCleanName[]) {
  const people = names
    .filter((name) => name.type === "Person")
    .map(({ value }) => wordsOf(value).map(({ key }) => key))
  return {
    parts: new Set(people.flat().filter((key) => !PARTICLE.test(key))),
    joined: new Set(
      people
        .filter((keys) => keys.length > 1)
        .map((keys) => keys.join(""))
        .filter((key) => key.length >= 6)
    ),
  }
}

/** Where a known person is meant by a part of the name: "dana", "danas", "danawhitlock". */
function partPlaces(
  raw: string,
  key: string,
  find: ReturnType<typeof wordFinder>
): [number, number][] {
  if (isFirstName(key))
    return [...find(key), ...(OTHER_WORD.has(`${key}s`) ? [] : find(`${key}s`))]
  // "Will" may be a person and "will" is a word, so any other part needs its capital.
  return isOrdinary(key)
    ? []
    : find(key).filter(([from]) => STARTS_CAPITAL.test(raw.charAt(from)))
}

const NAME_KIND: Readonly<Record<GateCleanName["type"], AccessHide>> = {
  Person: "people",
  Company: "people",
  Place: "when",
}

/**
 * One owner for every character: the surest piece first, then the longest. What is left of a
 * weaker piece stays a detail of its own, so settling an overlap never shows more.
 */
function settle(raw: string, pieces: readonly Piece[]): Piece[] {
  const owner = new Array<Piece | undefined>(raw.length)
  const order = [...pieces].sort(
    (x, y) => x.rank - y.rank || y.to - y.from - (x.to - x.from)
  )
  for (const piece of order)
    for (let i = piece.from; i < piece.to; i++) owner[i] ??= piece
  const settled: Piece[] = []
  for (let i = 0; i < raw.length;) {
    const piece = owner[i]
    let end = i + 1
    while (end < raw.length && owner[end] === piece) end++
    if (piece !== undefined) {
      // A password is never cut down: its last characters are part of it.
      const whole =
        piece.kind === "secret" || (piece.from === i && piece.to === end)
      const [a, b] = whole ? [i, end] : trimmed(raw, i, end)
      if (b > a && (piece.kind === "secret" || HAS_WORD.test(raw.slice(a, b))))
        settled.push({ ...piece, from: a, to: b })
    }
    i = end
  }
  return settled
}

/** "I sat near Dana" is no place when the text names Dana elsewhere: both are hidden at once. */
function asPeople(raw: string, pieces: readonly Piece[]): Piece[] {
  const people = new Map<string, Piece>()
  const keysOf = ({ from, to }: Piece) =>
    wordsOf(raw.slice(from, to)).map(({ key }) => key)
  for (const piece of pieces)
    if (piece.kind === "people")
      for (const key of keysOf(piece)) people.set(key, piece)
  return pieces.map((piece) => {
    if (piece.loose === undefined) return piece
    const [first] = keysOf(piece).flatMap((key) => people.get(key) ?? [])
    return first !== undefined
      ? { ...piece, kind: "people", type: first.type }
      : piece
  })
}

/**
 * Whole sentences about a sensitive subject, stretched over any detail that crosses their edge.
 * Two that then touch are one, so neither can be left out for the other.
 */
function sentencesOf(marks: readonly Piece[], details: readonly Piece[]) {
  const joined: Piece[] = []
  for (const mark of [...marks].sort((x, y) => x.from - y.from)) {
    const one = { ...mark }
    for (const detail of details)
      if (detail.from < one.to && detail.to > one.from) {
        one.from = Math.min(one.from, detail.from)
        one.to = Math.max(one.to, detail.to)
      }
    const last = joined.at(-1)
    if (last !== undefined && one.from < last.to)
      last.to = Math.max(last.to, one.to)
    else joined.push(one)
  }
  return joined
}

/** A sentence as it may be kept: the passwords in it are cut out. */
function withoutSecrets(raw: string, piece: Piece, secrets: readonly Piece[]) {
  let value = ""
  let at = piece.from
  for (const secret of secrets) {
    if (secret.from < at || secret.to > piece.to) continue
    value += `${raw.slice(at, secret.from)}(password removed)`
    at = secret.to
  }
  return value + raw.slice(at, piece.to)
}

/** Every private detail of a text, once, in the order they first appear. */
export function cleanDetails(
  raw: string,
  options: CleanDetailOptions
): GateCleanDetail[] {
  const find = wordFinder(raw)
  const pieces: Piece[] = []
  const private_: Piece[] = []
  const finder: MaskOptions = {
    hide: CLEAN_KINDS,
    terms: options.terms,
    flags: options.flags,
  }
  const plain = privatePlaces(raw, finder)
  const known = namesApart(options.names ?? [])
  const isKnownName = (word: string) => known.parts.has(wordKey(word))
  for (const mark of [
    ...plain,
    ...titleSecrets(raw, finder, plain, isKnownName),
  ]) {
    if (mark.kind === "secret")
      pieces.push({ ...mark, kind: "secret", type: "Detail", rank: 0 })
    else
      (mark.kind === "sensitive" ? private_ : pieces).push(
        ...typed(raw, mark.kind, mark.from, mark.to)
      )
  }
  for (const word of options.words ?? [])
    for (const [from, to] of ownPlaces(raw, word, find))
      pieces.push({ kind: "own", type: "Detail", from, to, rank: 1 })
  const names = new Map(
    (options.names ?? []).map((name) => [
      `${name.type}|${wordsOf(name.value)
        .map(({ key }) => key)
        .join(" ")}`,
      name,
    ])
  )
  for (const name of names.values())
    for (const [from, to] of find(name.value))
      pieces.push({
        kind: NAME_KIND[name.type],
        type: name.type,
        from,
        to,
        rank: 8,
      })
  for (const [from, to] of [
    ...[...known.joined].flatMap(find),
    ...[...known.parts].flatMap((key) => partPlaces(raw, key, find)),
  ])
    pieces.push({ kind: "people", type: "Person", from, to, rank: 9 })
  // A name found once is hidden everywhere, also where it starts a sentence.
  const said = new Set(
    pieces
      .filter((piece) => piece.type === "Person")
      .flatMap((piece) => raw.slice(piece.from, piece.to).split(/[\s.]+/u))
      .filter((word) => /^\p{Lu}[\p{L}\p{M}'\u2019-]+$/u.test(word))
      .filter((word) => !TITLE.test(word) && !NOT_PRIVATE.has(plainWord(word)))
  )
  for (const word of said)
    for (const [from, to] of find(word))
      if (STARTS_CAPITAL.test(raw.slice(from, to)))
        pieces.push({ kind: "people", type: "Person", from, to, rank: 11 })
  const settled = asPeople(raw, settle(raw, pieces))
  const secrets = settled.filter((piece) => piece.kind === "secret")
  const all = [...settled, ...sentencesOf(private_, settled)].sort(
    (x, y) => x.from - y.from || y.to - x.to
  )

  // "Dana" is "Dana Whitlock" when only one full name in the text fits.
  const full = new Map<string, Map<string, string>>()
  const confirmed = new Set(
    (options.names ?? []).map((name) => fold(name.value))
  )
  for (const piece of all) {
    if (piece.type !== "Person") continue
    const value = raw.slice(piece.from, piece.to).replace(/\s+/gu, " ")
    if (!value.includes(" ")) continue
    const key = fold(value)
    // "Told Dana" at the start of a sentence looks like a full name and is none.
    if (
      STARTS_SENTENCE.test(
        raw.slice(Math.max(0, piece.from - 8), piece.from)
      ) &&
      !confirmed.has(key)
    )
      continue
    for (const word of key.split(" ")) {
      const held = full.get(word) ?? new Map<string, string>()
      full.set(word, held.set(key, value))
    }
  }
  const valueOf = (piece: Piece): string => {
    if (piece.kind === "sensitive") return withoutSecrets(raw, piece, secrets)
    const value = raw.slice(piece.from, piece.to)
    if (piece.type !== "Person" || /\s/u.test(value)) return value
    const fits = [...(full.get(fold(value))?.values() ?? [])]
    const [only] = fits
    return only !== undefined && fits.length === 1 ? only : value
  }

  const keyOf = (type: GateCleanType, value: string) => `${type}|${fold(value)}`
  const numbers = new Map(
    (options.numbered ?? []).map((item) => [
      keyOf(item.type, item.value),
      item.n,
    ])
  )
  let next = Math.max(0, ...numbers.values())
  const found = new Map<string, GateCleanDetail>()
  for (const piece of all) {
    if (
      piece.kind === "people" &&
      RELATIVE.test(raw.slice(piece.from, piece.to))
    )
      continue
    const span = { from: piece.from, to: piece.to }
    if (piece.kind === "secret") {
      found.set(`secret|${String(piece.from)}`, {
        n: 0,
        kind: "secret",
        type: "Detail",
        value: "",
        spans: [span],
        at: 0,
      })
      continue
    }
    const value = valueOf(piece)
    const key = keyOf(piece.type, value)
    const held = found.get(key)
    if (held !== undefined) {
      held.spans.push(span)
      continue
    }
    const n = numbers.get(key) ?? ++next
    found.set(key, {
      n,
      kind: piece.kind,
      type: piece.type,
      value,
      spans: [span],
      at: 0,
    })
  }

  const details = [...found.values()]
  CLEAN_KINDS.forEach((kind, index) => {
    const own = details.filter((detail) => detail.kind === kind)
    own.forEach((detail, i) => {
      detail.at = index * 100 + Math.ceil(((i + 1) * 100) / own.length)
    })
  })
  // The same words found as two kinds are hidden together, so neither gives the other away.
  const first = new Map<string, number>()
  for (const { kind, value, at } of details)
    if (kind !== "secret" && kind !== "sensitive")
      first.set(fold(value), Math.min(at, first.get(fold(value)) ?? at))
  for (const detail of details)
    if (detail.kind !== "secret" && detail.kind !== "sensitive")
      detail.at = first.get(fold(detail.value)) ?? detail.at
  return details
}
