import type {
  GateCleanDetail,
  GateCleanItem,
  GateCleanOpen,
  GateCleanPiece,
  GateCleanType,
} from "../generated/types"
import { inAddresses } from "./addresses"

// Stand-ins that can find their way back. A cleaned text gets three random letters, and they go
// inside each of its stand-ins ("[Person WXV1]"), so an answer pasted days later names the text it
// belongs to. Nothing here stores or logs anything: the caller passes the tables in.

/** Consonants without L and Y: no words, and nothing that reads as a digit. */
const ALPHABET = "BCDFGHJKMNPQRSTVWXZ"

/**
 * What three of these letters already stand for in ordinary mail: "PDF1" and "BMW3" would be read as
 * something else, and hidden where they are not a stand-in. A reader's own letters are none of them.
 */
export const COMMON_LETTERS = `
  BBC BBQ BMC BMJ BMR BMW BMX BPD BPH BPM BRB BSC BST BTC BTW CBC CBD CBS CBT CCC CCD CDC CDN CDR
  CDT CFC CFM CFR CFS CGT CHF CHP CMD CMS CNC CNN CNS CPC CPD CPR CPT CRC CRM CRP CRT CSC CSR CSS
  CST CSV CTC CTR CVC CVD CVS CVV CZK DBS DDR DDS DDT DFW DHS DKK DMC DMS DMV DNR DNS DPD DPH DPS
  DRC DRM DSM DST DTC DTP DVD DVM DVR DVT DWP FBR FCC FDR FHD FMC FPS FRB FRS FSB FTC FTD FTP FTR
  FWB FWD GBH GBP GCP GDP GHZ GMB GMC GMP GMT GNC GPM GPS GPT GSM GST GTM HBR HDD HGH HGV HKD HMS
  HPV HRC HRK HRS HRT HST HSV HTC HVD JCB JFK JPG JPM JST JVC KBB KFC KGB KHZ KJV KKR KMH KPH KRW
  KWH MBC MCQ MDF MDM MDT MFN MGM MGR MHC MHZ MMC MMR MMS MNC MPC MPG MPH MPS MRC MRN MRP MRR MSC
  MSG MSN MSP MSR MST MTB MTG MTN MTV MVP MWH NBC NCT NDC NFC NFT NGN NHK NHS NHT NMR NNW NPR NPS
  NPV NRC NSC NSF NSW NTP NTS NVM NWS NZD PBS PCB PCM PCP PCR PCT PDF PDP PDT PFC PGP PHD PHP PHX
  PKG PKR PMC PMP PMS PMT PNC PNG PPC PPD PPM PPP PPS PPT PPV PRC PSD PSG PSR PST PTS PVC PVR PWC
  PWR QBR QTR RBC RBS RCD RCM RCS RCT RDS RFC RFP RFQ RGB RHS RMB RMD RMS RNC RNG RPG RPM RSM RSS
  RSV RTD RTF RTP RTX SBC SCC SCR SCT SDK SDN SDR SDS SFC SFX SGD SGT SMB SMR SMS SMT SNP SPC SPD
  SPF SPV SQM SRC SRS SRT SSB SSC SSD SSG SSH SSN SSP SST SSW STB STC STD STR SVG SVP SVR SWF SWP
  SWR TBC TBD TBH TBS TCM TCP TDD TDS TFR TFT TGV THB THC THX TKT TMC TMJ TMZ TNT TPM TPS TRC TRX
  TSB TSH TSP TSS TTC TTD TTM TTS TVR TVS TWD TXT VBS VCR VCS VFR VFX VGC VHF VHS VMT VPC VPN VPS
  VRM VSD VST VTC VTR WBC WCB WCS WDC WFH WMD WMS WNW WPM WPP WPS WRC WRT WSB WSJ WSW WTC WTF WTH
  WTS WWF WWW XPS XRD XRF XRP
`

/** How many letters differ. Two texts always differ in two, so one slip never names another. */
export function lettersApart(a: string, b: string): number {
  let apart = 0
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) apart++
  return apart
}

/**
 * Three letters that `taken` leaves free, or undefined when none are: ones the text does not hold,
 * unless it holds them all. Stand-ins that are not for one text hand in `COMMON_LETTERS` as that.
 * `pick(n)` is a random integer below n.
 */
export function newLetters(
  taken: readonly string[],
  text: string,
  pick: (below: number) => number
): string | undefined {
  const upper = text.toUpperCase()
  // Every combination that is a taken one, or one letter away from it.
  const near = new Set(
    taken.flatMap((other) =>
      [0, 1, 2].flatMap((at) =>
        [...ALPHABET].map(
          (letter) => other.slice(0, at) + letter + other.slice(at + 1)
        )
      )
    )
  )
  const free: string[] = []
  const unsaid: string[] = []
  for (const a of ALPHABET)
    for (const b of ALPHABET)
      for (const c of ALPHABET) {
        const letters = a + b + c
        if (near.has(letters)) continue
        free.push(letters)
        if (!upper.includes(letters)) unsaid.push(letters)
      }
  const from = unsaid.length === 0 ? free : unsaid
  return from.length === 0 ? undefined : from[pick(from.length)]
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
/** A bracket, also as Markdown escapes it, a stand-in that lost its brackets, or an amount. */
const TOKEN = new RegExp(
  `\\\\?\\[([^\\[\\]\\n]{1,60}?)\\\\?\\]|(?<![\\p{L}\\p{N}])((?:(?:${TYPE})[ -]?)?${LETTERS}[ -]?\\d{1,9})(?![\\p{L}\\p{N}])|([$\\u20AC\\u00A3] ?\\d[\\d,]{0,20}(?:\\.\\d{1,6})?)`,
  "giu"
)
const STAND_IN = new RegExp(
  `^(?:(${TYPE})[ -]{0,4})?(?:(${LETTERS})[ -]{0,4})?(\\d{1,9})$`,
  "iu"
)
const LETTERS_LEFT = new RegExp(
  `(?:^|[^\\p{L}])(${LETTERS})[ -]?(\\d{1,9})(?!\\d)`,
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

/** No honest answer comes near this many characters of details. */
const MOST_BACK = 1_000_000
/** How often the answer is looked at again. After that nothing goes back. */
const MOST_ROUNDS = 3

/** What becomes of one stand-in. */
type Outcome =
  | { kind: "plain" }
  | { kind: "left"; why: GateCleanPiece["why"] & string }
  | { kind: "back" | "ask"; letters: string; item: GateCleanItem }

/**
 * Leaves every detail out that would end up in an address. It looks at the answer as it would read
 * with the details in it, because two of them side by side can make an address too, and looks again
 * after leaving one out, because that changes the text.
 */
function keepOutOfAddresses(
  answer: string,
  tokens: readonly Token[],
  outcomes: Outcome[]
): void {
  const refusedWith = (asks: boolean): number[] => {
    let text = ""
    let at = 0
    const places: { index: number; from: number; to: number }[] = []
    tokens.forEach((token, index) => {
      text += answer.slice(at, token.from)
      at = token.to
      const outcome = outcomes[index]
      const from = text.length
      if (outcome === undefined || !("item" in outcome)) text += token.raw
      else {
        text += outcome.kind === "back" || asks ? outcome.item.value : token.raw
        places.push({ index, from, to: text.length })
      }
    })
    text += answer.slice(at)
    const inside = inAddresses(text, places)
    return places.flatMap(({ index }, i) => (inside[i] === true ? [index] : []))
  }
  for (let round = 0; ; round++) {
    const refused = new Set([...refusedWith(true), ...refusedWith(false)])
    if (refused.size === 0) return
    outcomes.forEach((outcome, index) => {
      if ("item" in outcome && (refused.has(index) || round === MOST_ROUNDS))
        outcomes[index] = { kind: "left", why: "link" }
    })
  }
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

  // Near misses of several texts say nothing about which one the answer belongs to.
  const near = new Set<string>()
  const read = tokens.map(({ said, raw, bare, amount }): Outcome => {
    const left = (why: GateCleanPiece["why"] & string): Outcome => ({
      kind: "left",
      why,
    })
    if (amount)
      return figures === undefined || figures.has(raw.replace(/\s/gu, ""))
        ? { kind: "plain" }
        : left("figure")
    const ask = (letters: string, item: GateCleanItem): Outcome => {
      near.add(letters)
      return { kind: "ask", letters, item }
    }
    if (said === undefined) {
      // The kind got garbled but the letters and the number are there: ask.
      const [, lost = "", n = ""] = LETTERS_LEFT.exec(raw) ?? []
      const garbled = byLetters.get(lost.toUpperCase())?.get(Number(n))
      return garbled === undefined
        ? { kind: "plain" }
        : ask(lost.toUpperCase(), garbled)
    }
    const { letters, type, n } = said
    const fits = (item: GateCleanItem) =>
      type === "" || type === item.type.toLowerCase()
    if (byLetters.has(letters)) {
      const item = byLetters.get(letters)?.get(n)
      if (item === undefined) return left("unknown")
      return fits(item) ? { kind: "back", letters, item } : ask(letters, item)
    }
    if (deleted.has(letters)) return left("gone")
    if (letters !== "") {
      const close = [...byLetters].flatMap(([other, items]) => {
        const item = items.get(n)
        return item !== undefined &&
          lettersApart(other, letters) === 1 &&
          fits(item)
          ? [{ other, item }]
          : []
      })
      const [only] = close
      if (only !== undefined && close.length === 1)
        return ask(only.other, only.item)
      return bare && type === "" ? { kind: "plain" } : left("unknown")
    }
    const item = guess === undefined ? undefined : byLetters.get(guess)?.get(n)
    if (
      guess === undefined ||
      item === undefined ||
      item.type.toLowerCase() !== type
    )
      return left("unknown")
    return guess === picked
      ? { kind: "back", letters: guess, item }
      : ask(guess, item)
  })
  const [lead] = near
  if (own === undefined && lead !== undefined && near.size === 1)
    allowed.add(lead)
  let length = 0
  const outcomes = read.map((outcome): Outcome => {
    if (!("item" in outcome)) return outcome
    if (!allowed.has(outcome.letters)) return { kind: "left", why: "other" }
    length += outcome.item.value.length
    return length > MOST_BACK ? { kind: "left", why: "unknown" } : outcome
  })
  keepOutOfAddresses(answer, tokens, outcomes)

  const back = new Map<string, number>(own === undefined ? [] : [[own, 0]])
  const used = new Set<string>()
  const pieces: GateCleanPiece[] = []
  const plain = (raw: string) => {
    if (raw !== "") pieces.push({ kind: "text", raw, text: raw })
  }
  let at = 0
  tokens.forEach(({ from, to, raw }, index) => {
    plain(answer.slice(at, from))
    at = to
    const outcome = outcomes[index] ?? { kind: "plain" }
    if (outcome.kind === "plain") plain(raw)
    else if (outcome.kind === "left")
      pieces.push({ kind: "left", raw, text: raw, why: outcome.why })
    else {
      const { kind, letters, item } = outcome
      if (kind === "back") {
        back.set(letters, (back.get(letters) ?? 0) + 1)
        used.add(`${letters}${String(item.n)}`)
        pieces.push({ kind, raw, text: item.value })
      } else
        pieces.push({
          kind,
          raw,
          text: item.value,
          standIn: standIn(item.type, letters, item.n),
        })
    }
  })
  plain(answer.slice(at))

  return {
    pieces: joined(pieces),
    found: [...back].map(([letters, count]) => ({ letters, back: count })),
    others: [...new Set([...named.keys(), ...near])].filter(
      (letters) => !allowed.has(letters)
    ),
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
