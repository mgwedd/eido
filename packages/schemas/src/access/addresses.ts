// Which places of a text an app could read as part of a web or mail address. A private detail put
// there leaves the device as soon as the text is shown or a link is opened, so the cleaner puts none
// back there. Whoever wrote the text may be trying to get one out, so this never works out how an app
// would read a tricky text: one that runs, or that hides its addresses, gets no detail at all. In the
// rest it goes by the most lenient reader. A place wrongly refused only keeps its stand-in.

const SCHEMES =
  "(?:tel|sms|mailto|data|javascript|vbscript|blob|file|facetime(?:-audio)?|callto|skype|whatsapp|tg|sips?|xmpp|matrix|magnet|intent|geo|maps|shortcuts|view-source|https?|ftp|wss?)"
const SCHEME = new RegExp(`(?:^|[^\\p{L}\\p{N}])${SCHEMES}:`, "iu")
/** What an address starts with when it is written whole. */
const STARTS = `(?:${SCHEMES}:|[a-z][a-z0-9+.-]{0,30}:[/\\\\]|[/\\\\]{2}|www\\.)`
const STARTS_ADDRESS = new RegExp(`^${STARTS}`, "iu")
/** "evil.example" and "192.0.2.4", but not "e.g." or "1.5". */
const HOST =
  /[\p{L}\p{N}-]\.(?:\p{L}{2}|xn--)|\d{1,3}(?:\.\d{1,3}){3}|\blocalhost\b/iu

/**
 * Texts that can do more than be read. A tag with an attribute, a style sheet, a script and a form
 * can send any part of the page; so can a spreadsheet formula with any cell. An address written in
 * character codes or with "\" inside it is only there to get past a check like this one.
 */
const ACTIVE: readonly RegExp[] = [
  /<[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?[\s/][^<>]*=/iu,
  /<(?:script|style|form|svg|math|base|link|meta|iframe|object|embed|template|xmp|!\[|\?)/iu,
  /=[^\n]{0,300}?\b(?:image|hyperlink|webservice|import(?:xml|html|data|feed|range))\s{0,20}\(/iu,
  /&(?:colon|sol|period|commat|bsol|num|quest|equals|percnt|tab|newline|lpar|rpar|lsqb|lbrack|rsqb|rbrack|lcub|lbrace|rcub|rbrace|lowbar|dash|hyphen)\b/iu,
  /\\[:@]|:\\?\/\\\/|:\\\/\//u,
]
const CODE = /&#(?:x([0-9a-f]{1,8})|(\d{1,8}))/giu

function isActive(text: string): boolean {
  return (
    ACTIVE.some((pattern) => pattern.test(text)) ||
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
    if (from === 0 || /[\t\n\r ]/.test(text.charAt(from - 1)))
      return text.slice(from, at)
    if (at - from > RUN) return undefined
  }
}

const PLAIN_TAG = /^[\s\S]*<\/?[a-z][a-z0-9]{0,20}\/?>/iu
/** A mail address is over at a sign that lists use, unless a web address runs through it. */
const MAIL_OVER = /^[^/\\?]*@[\p{L}\p{N}.-]{1,253}["|;,<]/u

/** Whether what stands against a detail makes an address of the two. */
function makesAddress(before: string, after: string): boolean {
  const left = plainForm(before).replace(PLAIN_TAG, "").replace(MAIL_OVER, "")
  // Only letters, digits and a few signs right after a detail can be one address with it.
  const right = plainForm(after)
  const [joined = ""] = /^[\p{L}\p{N}._%+~-]*/u.exec(right) ?? []
  const next = right.slice(joined.length)
  return (
    [left, unescaped(left)].some(
      (one) =>
        /[\p{L}\p{N}]@|:[/\\]|[/\\]{2}|www\.|%[0-9A-F]{2}/iu.test(one) ||
        SCHEME.test(one) ||
        HOST.test(one)
    ) ||
    /^(?:\\?@[\p{L}\p{N}[]|:\/\/)/u.test(next) ||
    /%[0-9A-F]{2}/iu.test(joined) ||
    // "Dana.He left" lacks a space; "Dana.evil.example" is a site.
    /\.[\p{L}\p{N}-]{1,63}\.(?:\p{L}{2}|xn--)|[\p{L}\p{N}_-]\.(?:\p{L}{2}|xn--)/iu.test(
      joined.replace(/^\.(?=\p{L}+$)/u, "")
    )
  )
}

const WHOLE_BEFORE = new RegExp(`(?:^|[(<["'|])${SCHEMES}:$`, "iu")
const WHOLE_AFTER = /^(?:$|[\s)>"'\]|]|[.,;](?:\s|$))/u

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
    // "mailto:" and one detail: the address is the owner's own, whole, and tells nobody else.
    if (WHOLE_BEFORE.test(before) && WHOLE_AFTER.test(text.slice(to, to + 2)))
      return false
    for (let zone = zones[next]; zone !== undefined && zone.from < from;) {
      reach = Math.max(reach, zone.to)
      zone = zones[++next]
    }
    return reach > from || makesAddress(before, text.slice(to, to + 300))
  })
}
