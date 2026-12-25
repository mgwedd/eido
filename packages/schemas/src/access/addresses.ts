// Which places of a text an app could read as part of a web or mail address. A private detail put
// there leaves the device as soon as the text is shown or a link is opened, so the cleaner puts none
// back there. Whoever wrote the text may be trying to get one out, so this never works out how an app
// would read a tricky text: one that runs, or that hides its addresses, gets no detail at all. In the
// rest it goes by the most lenient reader. A place wrongly refused only keeps its stand-in.

const SCHEMES =
  "(?:tel|sms|mailto|data|javascript|vbscript|blob|file|facetime(?:-audio)?|callto|skype|whatsapp|tg|sips?|xmpp|matrix|magnet|intent|geo|maps|shortcuts|view-source|https?|ftp|wss?)"
const SCHEME = new RegExp(`(?:^|[^\\p{L}\\p{N}])${SCHEMES}:`, "iu")
/** What an address starts with when it is written whole. */
const STARTS = `(?:url:\\s{0,20})?(?:${SCHEMES}:|[a-z][a-z0-9+.-]{0,30}:[/\\\\]|[/\\\\]{2}|www\\.)`
const STARTS_ADDRESS = new RegExp(`^${STARTS}`, "iu")
/** "evil.example" and "192.0.2.4", but not "e.g." or "1.5". */
const HOST =
  /[\p{L}\p{N}-]\.(?:\p{L}{2}|xn--)|\d{1,3}(?:\.\d{1,3}){3}|\blocalhost\b/iu

/**
 * Texts that can do more than be read. A tag with an attribute, a style sheet, a script and a form
 * can send any part of the page; so can a spreadsheet formula with any cell, and a formula of TeX
 * that names what stands in it. An address written in character codes or with "\" inside it is only
 * there to get past a check like this one.
 */
const ACTIVE: readonly RegExp[] = [
  /<(?:script|style|form|svg|math|base|link|meta|iframe|object|embed|template|xmp|!\[|\?)/iu,
  /\b(?:hyperlink|webservice|encodeurl|import(?:xml|html|data|feed|range))\s*\(/iu,
  /&(?:colon|sol|period|commat|bsol|num|quest|equals|percnt|tab|newline|lpar|rpar|lsqb|lbrack|rsqb|rbrack|lcub|lbrace|rcub|rbrace|lowbar|dash|hyphen)\b/iu,
  /\\[:@]|:\\?\/\\\/|:\\\/\//u,
  /\\(?:[gex]?def|let|(?:re)?newcommand|providecommand|href|url|includegraphics|require|html[a-z]{0,10}|style|cssid|class|unicode|input|write)(?![a-z])/iu,
  // A picture or a link of reStructuredText, whose address goes on in the next lines.
  /(?:^|\n)[ \t]*\.\.[ \t]+(?:[\w-]{1,40}::|_|\|)/u,
  // The same of AsciiDoc, whose address may hold spaces.
  new RegExp(`\\b(?:image|video|audio|link|include)::?(?=${STARTS})`, "iu"),
]
const TAG = /<[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?(?=[\s/])/giu
/** A cell that starts with "=" is a formula to a spreadsheet, and one in quotes can hold lines. */
const FORMULA = /(?:^|[\t\n,;|"'])[ \t]{0,200}(=[^\n]{0,2000})/gu
const QUOTED_FORMULA = /["'][ \t]{0,200}(=[\s\S]{0,2000})/gu
/** So can one that starts with these, but so does a list. */
const SIGNED_FORMULA = /(?:^|[\t\n,;|"'])[ \t]{0,200}([+@-][^\n]{0,2000})/gu
/** A quoted address, a call with a quoted text, a cell or a call in it, or texts joined by "&". */
const COMPUTES = new RegExp(
  `["\u201C]\\s{0,20}${STARTS}|[\\p{L}\\p{N}._]\\s{0,20}\\(\\s{0,20}(?:["\u201C]|\\$?[a-z]{1,3}\\$?\\d{1,7}\\s{0,20}[,:&]|\\p{L}[\\p{L}\\p{N}._]{0,40}\\()|["\u201D)]\\s{0,20}&|&\\s{0,20}(?:["\u201C]|\\$?[a-z]{1,3}\\$?\\d)`,
  "iu"
)

/** Whether a spreadsheet could read some cell as a formula that builds something. */
function hasFormula(text: string): boolean {
  const holds = (cells: RegExp, builds: RegExp) =>
    [...text.matchAll(cells)].some(([, cell = ""]) => builds.test(cell))
  return (
    holds(FORMULA, /[(&]/u) ||
    holds(QUOTED_FORMULA, COMPUTES) ||
    holds(SIGNED_FORMULA, COMPUTES)
  )
}

/** Whether some tag has an attribute: a "=" before the tag's end, whatever stands between. */
function hasAttributes(text: string): boolean {
  let equals = -1
  let end = -1
  for (const { index } of text.matchAll(TAG)) {
    if (equals < index) equals = text.indexOf("=", index)
    if (equals === -1) return false
    if (end !== Infinity && end < index) {
      const next = text.indexOf(">", index)
      end = next === -1 ? Infinity : next
    }
    if (equals < end) return true
  }
  return false
}

const CODE = /&#(?:x([0-9a-f]{1,8})|(\d{1,8}))/giu

function isActive(text: string): boolean {
  return (
    ACTIVE.some((pattern) => pattern.test(text)) ||
    hasAttributes(text) ||
    hasFormula(text) ||
    [...text.matchAll(CODE)].some(([, hex, decimal]) => {
      const code = hex === undefined ? Number(decimal) : parseInt(hex, 16)
      // Quotes, dashes and the signs that a page must write as codes are ordinary.
      return (
        code > 0x10_ff_ff ||
        /[a-z0-9:/.@\\?#=%()[\]{}\s\p{Cf}\p{Cc}]/iu.test(
          code === 0xa0 ? "" : String.fromCodePoint(code).normalize("NFKC")
        )
      )
    })
  )
}

const OPENS = new RegExp(
  `\\]\\(|\\]:|\\]\\s{1,3}\\((?=\\s{0,200}${STARTS})|[(<{"'\`[](?=\\s{0,200}${STARTS})`,
  "giu"
)
const CLOSES: Readonly<Record<string, string>> = {
  "(": ")",
  "<": ">",
  "{": "}",
  "[": "]",
}
const BLANK_LINE = /\n[ \t]*\n/g
/** How far a word is read. A longer one is taken for an address. */
const RUN = 1_000
/** How many characters all the openings of one text may take to follow. Past it, all is refused. */
const WORK = 4_000_000

/** Full-width letters and signs as plain ones, and without what does not show. */
const plainForm = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replaceAll("\u3002", ".")
const unescaped = (text: string) => text.replace(/\\(?=[!-/:-@[-`{-~])/gu, "")

/** Only what starts after `from` goes into the address: what starts there is the address. */
type Zone = { from: number; to: number }

/** The end of a stretch that a closing sign ends, with "\" before a sign that does not count. */
function closed(text: string, from: number, to: number, close: string): number {
  for (let at = from; at < to; at++) {
    const char = text.charAt(at)
    if (char === "\\") at++
    else if (char === close) return at + 1
  }
  return to
}

/** The end of what stands in the brackets of a Markdown link: an address, then maybe a title. */
function targetEnd(
  text: string,
  from: number,
  to: number,
  titles: boolean
): number {
  let depth = 1
  let at = from
  if (text.charAt(at) === "<") at = closed(text, at + 1, to, ">")
  for (; at < to; at++) {
    const char = text.charAt(at)
    if (char === "\\") at++
    else if (char === "(") depth++
    else if (char === ")" && --depth === 0) return at + 1
    else if (
      titles &&
      (char === '"' || char === "'") &&
      /\s/u.test(text.charAt(at - 1))
    )
      at = closed(text, at + 1, to, char) - 1
  }
  return to
}

/** Stretches that are one address to some reader, spaces included, in order. */
function zonesOf(text: string): Zone[] {
  const breaks = [...text.matchAll(BLANK_LINE)].map((match) => match.index)
  const zones: Zone[] = []
  let nextBreak = 0
  let work = 0
  for (const { 0: sign, index } of text.matchAll(OPENS)) {
    if (work > WORK) return [...zones, { from: index, to: text.length }]
    const start = index + sign.length
    while ((breaks[nextBreak] ?? Infinity) < start) nextBreak++
    const paragraph = breaks[nextBreak] ?? text.length
    const lead = /^\s{0,200}/u.exec(text.slice(start, start + 200))?.[0] ?? ""
    const from = start + lead.length
    let to: number
    if (sign === "]:") {
      // "[1]: https://a.example": the address can stand on the next line.
      const word = unescaped(
        plainForm(text.slice(from, from + 300).split(/\s/u, 1)[0] ?? "")
      )
      if (!STARTS_ADDRESS.test(word) && !HOST.test(word) && !/[</]/u.test(word))
        continue
      const line = text.indexOf("\n", from)
      to = Math.max(
        line === -1 ? text.length : line,
        word.startsWith("<") ? closed(text, from + 1, paragraph, ">") : 0
      )
    } else if (sign.startsWith("]"))
      to = Math.max(
        targetEnd(text, from, paragraph, true),
        targetEnd(text, from, paragraph, false)
      )
    else to = closed(text, start, paragraph, CLOSES[sign] ?? sign)
    work += to - index
    zones.push({ from, to })
  }
  return zones.sort((a, b) => a.from - b.from)
}

/** What stands before a place, back to the last space; undefined when that is too far. */
function wordBefore(text: string, at: number): string | undefined {
  for (let from = at; ; from--) {
    if (from === 0 || /[\t\n ]/.test(text.charAt(from - 1)))
      return text.slice(from, at)
    if (at - from > RUN) return undefined
  }
}

/** An app that drops the tags reads what stands on both sides of one as one word. */
const PLAIN_TAGS = /<\/?[a-z][a-z0-9]{0,20}\/?>/giu
/** A mail address in a list or a table, with the sign that ends it still to come. */
const LISTED_MAIL =
  /(?:^|["|;,({[<>])([\p{L}\p{N}._+-]{1,64})@[\p{L}\p{N}.-]{1,253}(?=["|;,<\])])/u

/** Whether an address has started in what stands before a detail and still goes on there. */
function startsAddress(before: string): boolean {
  let left = before
  const isAddress = (one: string) =>
    [one, unescaped(one)].some(
      (form) =>
        /[\p{L}\p{N}]@|:[/\\]|[/\\]{2}|www\.|%[0-9A-F]{2}/iu.test(form) ||
        SCHEME.test(form) ||
        HOST.test(form)
    )
  // Each mail address that a list has ended is over, as long as no address ran into it.
  for (;;) {
    const mail = LISTED_MAIL.exec(left)
    if (mail === null) return isAddress(left)
    const name = mail[1] ?? ""
    const start = mail.index + mail[0].indexOf(`${name}@`)
    if (isAddress(left.slice(0, start)) || /^www\./iu.test(name)) return true
    left = left.slice(mail.index + mail[0].length)
  }
}

/** How much of what stands after a detail is read. A word that goes on past it is refused. */
const AFTER = 300
/** That much of what shows, however much that does not show stands between. */
const SHOWS_AFTER = new RegExp(
  `(?:[\\p{Cf}\\p{Default_Ignorable_Code_Point}]*[^\\p{Cf}\\p{Default_Ignorable_Code_Point}]){0,${String(AFTER)}}`,
  "uy"
)
function shownAfter(text: string, at: number): string {
  SHOWS_AFTER.lastIndex = at
  return plainForm(SHOWS_AFTER.exec(text)?.[0] ?? "")
}

/** What may stand right after a whole address, which ends it. */
const ENDS_ADDRESS = /^[)>"'\]|.,;:!?*_\u2019\u201D]{0,8}(?:\s|$)/u

/** Whether a web address that goes back whole would name another site with what stands after it. */
function goesOn(value: string, right: string): boolean {
  const link = /\S*$/u.exec(value)?.[0] ?? ""
  const isLink =
    STARTS_ADDRESS.test(link) || (HOST.test(link) && !link.includes("@"))
  // After one of these signs the site is settled.
  const settled = /^https?:\/\//iu.test(link) && /^[/?#]/u.test(right)
  if (!isLink || settled || ENDS_ADDRESS.test(right)) return false
  const word = /^\S*/u.exec(right)?.[0] ?? ""
  return (
    !/^[[)>"'\]|,;]/u.test(word) ||
    word.length > AFTER - 20 ||
    word.includes("@") ||
    HOST.test(word)
  )
}

/** Whether what stands against a detail makes an address of the two. */
function makesAddress(before: string, value: string, after: string): boolean {
  if (startsAddress(plainForm(before).replace(PLAIN_TAGS, ""))) return true
  // Markdown drops a "\" before a sign.
  return [after, unescaped(after)].some(
    (right) => goesOn(plainForm(value), right) || joinsAddress(before, right)
  )
}

function joinsAddress(before: string, right: string): boolean {
  // Only letters, digits and the signs of a mail name right after a detail can join it.
  const [name = ""] = (before.endsWith("<")
    ? /^[^\s@<>"(),:;[\\\]]*/u
    : /^[\p{L}\p{N}._%+~!#$&'*/=?^`{}-]*/u
  ).exec(right) ?? [""]
  const next = right.slice(name.length)
  const [site = ""] = /^[\p{L}\p{N}._%+~-]*/u.exec(right) ?? []
  return (
    name.length > AFTER - 20 ||
    /^(?:["'\u201D]?\\?@[\p{L}\p{N}[]|:\/\/|:[^\s/]{0,300}@)/u.test(next) ||
    /%[0-9A-F]{2}/iu.test(name) ||
    // "Dana.He left" lacks a space; "Dana.evil.example" is a site.
    /\.[\p{L}\p{N}-]{1,63}\.(?:\p{L}{2}|xn--)|[\p{L}\p{N}_-]\.(?:\p{L}{2}|xn--)/iu.test(
      site.replace(/^\.(?=\p{L}+$)/u, "")
    )
  )
}

/** "mailto:" right before a detail, with nothing but a bracket or a quote before that. */
const WHOLE_BEFORE = /(?:^|[(<["'|])((?:mailto|tel|sms):)$/iu
const WHOLE_AFTER = /^[)>"'\]|.,;]{0,8}(?:[\t\n ]|\r\n|$)/u

/** Answers, for places given in order, whether each is part of an address. */
export function inAddresses(
  text: string,
  places: readonly { from: number; to: number }[]
): boolean[] {
  if (places.length === 0) return []
  if (isActive(text)) return places.map(() => true)
  const zones = zonesOf(text)
  let next = 0
  let reach = 0
  return places.map(({ from, to }) => {
    const before = wordBefore(text, from)
    if (before === undefined) return true
    const after = shownAfter(text, to)
    // "mailto:" and one detail: the address is the owner's own, whole, and tells nobody else. It is
    // that only when no other address holds it and nothing else stands in its brackets.
    const [, scheme] = WHOLE_BEFORE.exec(before) ?? []
    if (scheme !== undefined && WHOLE_AFTER.test(after)) {
      const start = from - scheme.length
      if (
        !startsAddress(plainForm(before.slice(0, -scheme.length))) &&
        zones.every(
          (zone) =>
            zone.to <= from ||
            zone.from >= from ||
            (zone.from === start && zone.to <= to + 1)
        )
      )
        return false
    }
    for (let zone = zones[next]; zone !== undefined && zone.from < from;) {
      reach = Math.max(reach, zone.to)
      zone = zones[++next]
    }
    return reach > from || makesAddress(before, text.slice(from, to), after)
  })
}
