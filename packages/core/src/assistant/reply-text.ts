// The new part of a mail reply as plain text, without the mail it quotes. The body is another
// person's text and may be hostile, so everything here takes time in proportion to its length: only
// a bounded prefix is read, and it is walked line by line with patterns that cannot backtrack.
//
// Where a quote is marked with ">", only the marked lines go, so answers written between them stay.
// Where it is not (Outlook, most HTML mail), nothing after its first line can be told apart from the
// quoted mail, so all of it goes: a lost line is better than passing on somebody else's mail.

/** How much of a body is looked at. A quote of a long thread is longer than any reply to it. */
export const BODY_PREFIX = 100_000
/** The answer schema's limit, counted in UTF-16 units, of which a text has at least as many as characters. */
export const REPLY_TEXT_MAX = 6000

/** A line longer than this is prose, never the head of a quote. */
const MARK_MAX = 300
/** A wrapped "On <date> <name> wrote:" is at most this many lines and characters. */
const ATTRIBUTION_LINES = 4
const ATTRIBUTION_MAX = 500

export type ReplyText = {
  text: string
  /** The text leaves out something the sender may have written. */
  cut: boolean
}

const LINE_BREAK = /\r\n?|[\v\f\u0085\u2028\u2029]/gu
// Controls, bidi and zero-width characters, half surrogates, and every character that draws nothing
// (variation selectors and tags among them, which can carry hidden text).
const UNSEEN =
  /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu

/** `text` with one kind of line break and no character a reader cannot see. */
export const visibleText = (text: string): string =>
  text.replace(LINE_BREAK, "\n").replace(UNSEEN, "")

const words = (list: string): ReadonlySet<string> => new Set(list.split("|"))

type HeaderLabel = "from" | "date" | "to" | "cc" | "subject"

const HEADER_LABELS: ReadonlyMap<string, HeaderLabel> = new Map(
  (
    [
      ["from", "from|von|de|da|van|från|fra|od"],
      [
        "date",
        "sent|date|gesendet|datum|envoyé|envoye|enviado|enviado el|enviado em|enviada em|fecha|data|inviato|verzonden|skickat|sendt|dato|wysłano|wyslano",
      ],
      ["to", "to|an|à|a|para|aan|till|til|do"],
      ["cc", "cc|kopie|copie|kopia|kopi|dw"],
      [
        "subject",
        "subject|betreff|objet|asunto|assunto|oggetto|onderwerp|ämne|emne|temat",
      ],
    ] as const
  ).flatMap(([label, names]) =>
    names.split("|").map((name): [string, HeaderLabel] => [name, label])
  )
)
/** The date labels that only a mail program writes: "Date:" may stand in anybody's travel plans. */
const SENT_LABELS = words(
  "sent|gesendet|envoyé|envoye|enviado|enviado el|enviado em|enviada em|inviato|verzonden|skickat|sendt|wysłano|wyslano"
)
const LABEL_MAX = 24
const HEADER_WINDOW = 25
/** Lines between two headers that are not one: a long list of recipients that wrapped. */
const HEADER_GAP = 2

const DIVIDERS = words(
  "original message|original appointment|forwarded message|ursprüngliche nachricht|originalnachricht|original-nachricht|weitergeleitete nachricht|message d'origine|message original|message transféré|mensaje original|mensaje reenviado|mensagem original|mensagem encaminhada|messaggio originale|messaggio inoltrato|oorspronkelijk bericht|doorgestuurd bericht|ursprungligt meddelande|vidarebefordrat meddelande|wiadomość oryginalna|wiadomość przekazana dalej"
)
const FORWARD_LINES = words(
  "begin forwarded message|anfang der weitergeleiteten nachricht|début du message réexpédié|début du message transféré|inicio del mensaje reenviado|início da mensagem encaminhada|inizio messaggio inoltrato|begin doorgestuurd bericht"
)

const DATED_STARTS = [
  "on ",
  "am ",
  "le ",
  "el ",
  "em ",
  "il ",
  "in data ",
  "op ",
  "den ",
  "w dniu ",
  "dnia ",
  "in a message dated ",
]
const WROTE = [
  "wrote",
  "writes",
  "schrieb",
  "a écrit",
  "escribió",
  "escribio",
  "escreveu",
  "ha scritto",
  "schreef",
  "skrev",
  "napisał",
  "napisała",
  "napisał(a)",
  "pisze",
]
/** Those that stand before the name: "On Monday wrote Ada:". */
const BEFORE_NAME = words("schrieb|schreef|skrev")

const DAYS = String.raw`(?:mon|tues|wednes|thurs|fri|satur|sun)day|mon|tue|wed|thu|fri|sat|sun|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|mo|di|mi|do|fr|sa|so|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|lun|mar|mer|jeu|ven|sam|dim|lunes|martes|miércoles|jueves|viernes|sábado|domingo|mié|jue|vie|sáb|dom|segunda|terça|quarta|quinta|sexta|(?:segunda|terça|quarta|quinta|sexta)-feira|seg|ter|qua|qui|sex|lunedì|martedì|mercoledì|giovedì|venerdì|sabato|domenica|gio|maandag|dinsdag|woensdag|donderdag|vrijdag|zaterdag|zondag|ma|wo|vr|za|zo|måndag|tisdag|onsdag|torsdag|fredag|lördag|söndag|mån|tis|ons|tor|tors|fre|lör|sön|mandag|tirsdag|lørdag|søndag|man|tir|lør|søn|poniedziałek|wtorek|środa|środę|czwartek|piątek|sobota|sobotę|niedziela|niedzielę|pon|wt|śr|czw|pt|sob|niedz`
/** "On Monday", at the start of a line. */
const NAMES_DAY = new RegExp(
  `^(?:on|am|le|el|em|il|op|den|på|w|we) (?:${DAYS})(?![\\p{L}-])`,
  "u"
)
/** "Mon., 21 Dec 2026": a date that starts with its day. */
const STARTS_WITH_DAY = new RegExp(`^(?:${DAYS})[.,]{0,2} \\p{Nd}`, "u")
/** A year, a time or a date in digits. */
const DATE_LIKE =
  /(?<!\p{Nd})(?:(?:19|20)\p{Nd}{2}|\p{Nd}{1,2}[:.]\p{Nd}{2}|\p{Nd}{1,2}[./-]\p{Nd}{1,2}[./-]\p{Nd}{2,4})(?!\p{Nd})/u
/** Words of a date after "wrote on": "Monday, 21 December 2026 at 8:00 AM Eastern Standard Time". */
const DATE_WORDS = 12
/** Words of a name before "wrote on". */
const NAME_WORDS = 6
/** A sentence that starts with one of these, or has one beside the date, tells of a letter. */
const TELLS = words(
  "the|is|was|to|about|how|as|like|what|that|which|when|where|because|since|if|i|we|you|he|she|they|it|wie|als|comme|como|come"
)
const QUOTING = ["quoting ", "zitat von ", "citando "]

const DEVICE_MAX = 80
const DEVICE_STARTS = [
  "sent from ",
  "sent with ",
  "get outlook for ",
  "von meinem ",
  "gesendet von ",
  "gesendet mit ",
  "envoyé de ",
  "envoyé depuis ",
  "enviado desde ",
  "enviado do ",
  "enviado a partir do ",
  "inviato da ",
  "verstuurd vanaf ",
  "verzonden vanaf ",
  "skickat från ",
  "sendt fra ",
  "wysłane z ",
]
const DEVICES =
  /\b(?:iphone|ipad|android|samsung|galaxy|pixel|blackberry|outlook|gmail|mail|mobile|phone|handy|smartphone|windows)\b/u

const isQuoted = (line: string | undefined): boolean =>
  line?.trimStart().startsWith(">") === true
const hasDigit = (text: string): boolean => /\p{Nd}/u.test(text)
const startsWithAny = (text: string, starts: readonly string[]): boolean =>
  starts.some((start) => text.startsWith(start))

/** `text` without the dashes, stars and spaces around it. */
function bare(text: string): string {
  const drawn = (char: string | undefined): boolean =>
    char !== undefined && "-_=*~ \t".includes(char)
  let start = 0
  let end = text.length
  while (start < end && drawn(text[start])) start++
  while (end > start && drawn(text[end - 1])) end--
  return text.slice(start, end)
}

const withoutColon = (text: string): string =>
  text.endsWith(":") ? text.slice(0, -1).trimEnd() : text

/** "-----Original Message-----", "Begin forwarded message:" or a line of underscores. */
function isDivider(lower: string): boolean {
  if (/^_{20,}$/u.test(lower)) return true
  if (FORWARD_LINES.has(withoutColon(lower))) return true
  return (
    /^[-_=*~]{2}/u.test(lower) && DIVIDERS.has(bare(lower).replaceAll("’", "'"))
  )
}

function headerLabel(line: string): HeaderLabel | undefined {
  const colon = line.indexOf(":")
  if (colon < 1 || colon > LABEL_MAX) return undefined
  return HEADER_LABELS.get(bare(line.slice(0, colon).trim()).toLowerCase())
}

/** Whether a header can only be a mail's: it names an address, or when something was sent. */
function ofMail(line: string, label: HeaderLabel): boolean {
  const colon = line.indexOf(":")
  const value = line.slice(colon + 1)
  if (label === "from" || label === "to") return /[^\s@]@[^\s@]/u.test(value)
  return (
    label === "date" &&
    hasDigit(value) &&
    SENT_LABELS.has(bare(line.slice(0, colon).trim()).toLowerCase())
  )
}

/**
 * Whether the headers of a quoted mail start here, as Outlook writes them. A sender, a subject and a
 * date or recipient are needed: "From:", "To:" and "Date:" alone may be somebody's travel plans.
 * Without a subject, the three have to say that they are about a mail.
 */
function startsHeaders(lines: readonly string[], at: number): boolean {
  if (headerLabel(lines[at]?.trim() ?? "") === undefined) return false
  const found = new Set<HeaderLabel>()
  let mail = false
  let gap = 0
  for (const raw of lines.slice(at, at + HEADER_WINDOW)) {
    const line = raw.trim()
    if (line === "") continue
    const label = headerLabel(line)
    if (label === undefined) {
      gap++
      if (gap > HEADER_GAP) return false
      continue
    }
    gap = 0
    found.add(label)
    mail ||= ofMail(line, label)
    if (
      found.has("from") &&
      (found.has("subject")
        ? found.has("date") || found.has("to")
        : mail && found.has("date") && found.has("to"))
    )
      return true
  }
  return false
}

/** The first verb of writing in a line, with what stands before and after it. */
function wroteIn(
  lower: string
): { verb: string; before: string; after: string } | undefined {
  for (const verb of WROTE) {
    const at = lower.indexOf(` ${verb}`)
    const after = lower.slice(at + 1 + verb.length)
    if (at >= 0 && !/^(?:\p{L}|\(a\))/u.test(after))
      return { verb, before: lower.slice(0, at), after }
  }
  return undefined
}
const saysWrote = (lower: string): boolean => wroteIn(lower) !== undefined

const countWords = (text: string): number =>
  text.split(/\s+/u).filter((word) => word !== "").length

/**
 * "On Monday, Ada wrote:": with no digit in it, nothing but the name may stand beside the verb, set
 * apart by a comma where it stands before it.
 */
function namesDay(lower: string): boolean {
  const day = NAMES_DAY.exec(lower)?.[0]
  const wrote = day === undefined ? undefined : wroteIn(lower)
  if (day === undefined || wrote === undefined) return false
  const rest = withoutColon(wrote.after).trim()
  if (BEFORE_NAME.has(wrote.verb))
    return wrote.before === day && countWords(rest) <= NAME_WORDS
  const name = wrote.before.slice(day.length)
  return rest === "" && name.startsWith(",") && countWords(name) <= NAME_WORDS
}

/** "Owner/Org wrote on 12/21/2026 08:00:00 AM:", as Notes has it: a name, and nothing but a date. */
function datedAfter(lower: string): boolean {
  const wrote = wroteIn(lower)
  if (wrote === undefined || !DATE_LIKE.test(wrote.after)) return false
  const [first = ""] = wrote.before.split(/\s/u, 1)
  const after = wrote.after.split(/[\s,]+/u).filter((word) => word !== "")
  return (
    !TELLS.has(first) &&
    countWords(wrote.before) <= NAME_WORDS &&
    after.length <= DATE_WORDS + 1 &&
    !after.some((word) => TELLS.has(word))
  )
}

/** "On 3 Dec 2026, Ada wrote:", in lower case and on one line. */
const isDated = (lower: string): boolean =>
  lower.endsWith(":") &&
  ((startsWithAny(lower, DATED_STARTS) && hasDigit(lower)
    ? saysWrote(lower)
    : namesDay(lower)) ||
    (STARTS_WITH_DAY.test(lower) &&
      DATE_LIKE.test(lower) &&
      saysWrote(lower)) ||
    datedAfter(lower))

/** Whether a dated attribution can start with this line. */
const startsDated = (lower: string): boolean =>
  startsWithAny(lower, DATED_STARTS) ||
  NAMES_DAY.test(lower) ||
  (STARTS_WITH_DAY.test(lower) && DATE_LIKE.test(lower)) ||
  datedAfter(lower)

/** The last line of a dated attribution that starts at `at`, which mail programs wrap. */
function datedEnd(lines: readonly string[], at: number): number | null {
  if (!startsDated((lines[at] ?? "").trim().toLowerCase())) return null
  const joined: string[] = []
  for (let end = at; end < at + ATTRIBUTION_LINES; end++) {
    const line = lines[end]?.trim().toLowerCase() ?? ""
    if (line === "" || isQuoted(line)) return null
    joined.push(line)
    if (joined.join(" ").length > ATTRIBUTION_MAX) return null
    if (!isDated(joined.join(" "))) continue
    // "Monday 8:30 suits me." over "Ada wrote:" is the sender's own too.
    if (
      STARTS_WITH_DAY.test(joined[0] ?? "") &&
      joined.slice(0, -1).some((one) => /[.!?]$/u.test(one))
    )
      return null
    // A sentence right above the attribution ("On it.") is the sender's own.
    const later = joined.some(
      (_, from) => from > 0 && isDated(joined.slice(from).join(" "))
    )
    return later ? null : end
  }
  return null
}

/** "Ada <ada@example.com> wrote:" and the like, which name an address in place of a date. */
function namesWriter(lower: string): boolean {
  if (!lower.endsWith(":") || !lower.includes("@")) return false
  return (
    saysWrote(lower) ||
    startsWithAny(lower, QUOTING) ||
    (/^\p{Nd}/u.test(lower) && /[>)]$/u.test(withoutColon(lower)))
  )
}

/** "Sent from my iPhone": the device, not the sender, wrote it. */
const isDeviceLine = (lower: string): boolean =>
  lower.length <= DEVICE_MAX &&
  startsWithAny(bare(lower), DEVICE_STARTS) &&
  DEVICES.test(lower)

function nextLine(lines: readonly string[], after: number): string | undefined {
  for (let at = after + 1; at < lines.length; at++)
    if (lines[at]?.trim() !== "") return lines[at]
  return undefined
}

/** The lines the sender wrote, and whether an unmarked quote ended them. */
function ownLines(lines: readonly string[]): {
  own: string[]
  stopped: boolean
} {
  const own: string[] = []
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at] ?? ""
    if (isQuoted(line)) continue
    const lower = line.trim().toLowerCase()
    if (lower !== "" && lower.length <= MARK_MAX) {
      if (isDivider(lower) || startsHeaders(lines, at))
        return { own, stopped: true }
      const end = datedEnd(lines, at) ?? (namesWriter(lower) ? at : null)
      if (end !== null) {
        if (!isQuoted(nextLine(lines, end))) return { own, stopped: true }
        at = end
        continue
      }
      // With neither a date nor an address it may be prose, unless a marked quote follows.
      if (
        lower.endsWith(":") &&
        (saysWrote(lower) || startsWithAny(lower, QUOTING)) &&
        isQuoted(nextLine(lines, at))
      )
        continue
      if (isDeviceLine(lower)) continue
    }
    own.push(line.trimEnd())
  }
  return { own, stopped: false }
}

/** At most `max` UTF-16 units of `text`, never half a surrogate pair. */
export function capText(text: string, max: number): string {
  if (text.length <= max) return text
  const last = text.charCodeAt(max - 1)
  const split = last >= 0xd800 && last <= 0xdbff
  return text.slice(0, split ? max - 1 : max)
}

/** What the sender wrote in `body`, empty when it holds nothing but quoted mail. */
export function replyText(body: string): ReplyText {
  const lines = visibleText(body.slice(0, BODY_PREFIX)).split("\n")
  const { own, stopped } = ownLines(lines)
  const text = own
    .join("\n")
    .replace(/[^\S\n]{9,}/gu, " ".repeat(8))
    .replace(/\n{3,}/gu, "\n\n")
    .trim()
  return {
    text: capText(text, REPLY_TEXT_MAX),
    cut:
      text.length > REPLY_TEXT_MAX ||
      // Nothing above an unmarked quote: the answer, if any, is somewhere in or below it.
      (stopped ? text === "" : body.length > BODY_PREFIX),
  }
}
