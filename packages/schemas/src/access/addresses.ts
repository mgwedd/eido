// Which places of a text an app would read as part of a web or mail address, a link, an image or a
// tag. A private detail put there leaves the device as soon as the text is shown or a link is
// opened, so the cleaner puts none back there. It reads the text the way the most lenient reader
// would: a place wrongly called an address only keeps its stand-in.

const SCHEMES =
  "(?:tel|sms|mailto|data|javascript|vbscript|blob|file|facetime(?:-audio)?|callto|skype|whatsapp|tg|sips?|xmpp|matrix|magnet|intent|geo|maps|shortcuts|view-source|https?|ftp|wss?)"
const SCHEME = new RegExp(`(?:^|[^\\p{L}\\p{N}])${SCHEMES}:`, "iu")
/** What an address starts with when it is written whole. */
const STARTS = `(?:${SCHEMES}:|[a-z][a-z0-9+.-]{0,30}:[/\\\\]|[/\\\\]{2}|www\\.)`
const STARTS_ADDRESS = new RegExp(`^${STARTS}`, "iu")
/** "evil.example" and "192.0.2.4", but not "e.g." or "1.5". */
const HOST =
  /[\p{L}\p{N}-]\.(?:\p{L}{2}|xn--)|\d{1,3}(?:\.\d{1,3}){3}|\blocalhost\b/iu
const OPENS = new RegExp(
  `<(?=[\\p{L}/!?])|\\]\\s{0,3}\\(|\\]:|[("'\`{](?=\\s{0,3}${STARTS})`,
  "giu"
)
const CLOSES: Readonly<Record<string, string>> = { "(": ")", "{": "}" }
const BLANK_LINE = /\n[ \t]*\n/g
/** How far a run without spaces is read. A longer one is taken for an address. */
const RUN = 2_000
/** How many characters all the openings of one text may take to follow. Past it, all is refused. */
const WORK = 4_000_000

/** Full-width letters and signs as plain ones, and without what does not show. */
const plainForm = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replaceAll("\u3002", ".")

/** Only what starts after `from` goes into the address: what starts there is the address. */
type Zone = { from: number; to: number }

/** The end of a tag, or of all that a style sheet or a script holds; the text's end without one. */
function tagZoneEnd(text: string, from: number): number {
  let quote = ""
  let before = ""
  for (let at = from; at < text.length; at++) {
    const char = text.charAt(at)
    // A ">" in a quoted attribute does not end the tag.
    if (quote !== "") {
      if (char === quote) quote = ""
    } else if ((char === '"' || char === "'") && before === "=") quote = char
    else if (char === ">") {
      const [name] =
        /^(?:style|script)\b/iu.exec(text.slice(from, from + 8)) ?? []
      if (name === undefined) return at + 1
      const end = text.slice(at).search(new RegExp(`</${name}`, "iu"))
      return end === -1 ? text.length : at + end
    }
    if (!/\s/u.test(char)) before = char
  }
  return text.length
}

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
function targetEnd(text: string, from: number, to: number): number {
  let depth = 1
  let at = from
  while (at < to && /\s/u.test(text.charAt(at))) at++
  if (text.charAt(at) === "<") at = closed(text, at + 1, to, ">")
  for (; at < to; at++) {
    const char = text.charAt(at)
    if (char === "\\") at++
    else if (char === "(") depth++
    else if (char === ")" && --depth === 0) return at + 1
    else if ((char === '"' || char === "'") && /\s/u.test(text.charAt(at - 1)))
      at = closed(text, at + 1, to, char) - 1
  }
  return to
}

/** Stretches that are one address or tag to some reader, spaces included, in order. */
function zonesOf(text: string): Zone[] {
  const breaks = [...text.matchAll(BLANK_LINE)].map((match) => match.index)
  // With this tag even an address with no site in it goes to the site the tag names.
  const based = /<base\b/iu.test(text)
  const zones: Zone[] = []
  let nextBreak = 0
  let work = 0
  for (const { 0: sign, index: from } of text.matchAll(OPENS)) {
    if (work > WORK) return [...zones, { from, to: text.length }]
    const start = from + sign.length
    if (sign === "<") {
      const to = tagZoneEnd(text, start)
      work += to - from
      // "a <b and c" is no tag, but one with an address in it may still be read as one.
      if (
        to < text.length ||
        /^(?:style|script)\b|[=:/\\]/iu.test(text.slice(start))
      )
        zones.push({ from, to })
      continue
    }
    while ((breaks[nextBreak] ?? Infinity) < start) nextBreak++
    const paragraph = breaks[nextBreak] ?? text.length
    const lead = /^\s{0,200}/u.exec(text.slice(start, start + 200))?.[0] ?? ""
    const address = start + lead.length
    let to: number
    if (sign === "]:") {
      // "[1]: https://a.example": the address can stand on the next line.
      const word = plainForm(
        text.slice(address, address + 300).split(/\s/u, 1)[0] ?? ""
      )
      if (!STARTS_ADDRESS.test(word) && !HOST.test(word) && !/[</]/u.test(word))
        continue
      const line = text.indexOf("\n", address)
      to = Math.max(
        line === -1 ? text.length : line,
        word.startsWith("<") ? closed(text, address + 1, paragraph, ">") : 0
      )
    } else if (sign.startsWith("]")) to = targetEnd(text, start, paragraph)
    else to = closed(text, start, paragraph, CLOSES[sign] ?? sign)
    work += to - from
    zones.push({ from: based ? from : address, to })
  }
  return zones.sort((a, b) => a.from - b.from)
}

const SPACE = /[\p{Z}\p{Cc}]/u

/** What stands against a place, up to the next space; undefined when that is too far. */
function run(text: string, at: number, step: -1 | 1): string | undefined {
  let end = at
  for (;;) {
    const char = text.charAt(step === 1 ? end : end - 1)
    if (char === "" || SPACE.test(char))
      return step === 1 ? text.slice(at, end) : text.slice(end, at)
    end += step
    if (Math.abs(end - at) > RUN) return undefined
  }
}

/** Whether what stands against a detail makes an address of the two. */
function makesAddress(before: string, after: string): boolean {
  const left = plainForm(before)
  const right = plainForm(after)
  return (
    /[\p{L}\p{N}]@|:[/\\]|[/\\]{2}|www\.|%[0-9A-F]{2}/iu.test(left) ||
    SCHEME.test(left) ||
    HOST.test(left) ||
    /@[\p{L}\p{N}]|:\/\/|%[0-9A-F]{2}/iu.test(right) ||
    /^\.(?:\p{L}{2}|xn--)/iu.test(right) ||
    HOST.test(right)
  )
}

/** Answers, for places given in order, whether each is part of an address. */
export function inAddresses(
  text: string,
  places: readonly { from: number; to: number }[]
): boolean[] {
  const zones = zonesOf(text)
  let next = 0
  let reach = 0
  return places.map(({ from, to }) => {
    for (let zone = zones[next]; zone !== undefined && zone.from < from;) {
      reach = Math.max(reach, zone.to)
      zone = zones[++next]
    }
    if (reach > from) return true
    const before = run(text, from, -1)
    const after = run(text, to, 1)
    return (
      before === undefined || after === undefined || makesAddress(before, after)
    )
  })
}
