// Where a mail starts to repeat an earlier one. Mail programs mark it in many ways, and some hardly at
// all, so this errs towards finding one: it is for a mail of a thread that a reader began by stand-in,
// where what is repeated can be the reader's own words with the real people in them (ADR 0025). The
// gate cuts there what it gives, and core what a model reads.
//
// Anyone can send a mail that is made to take long, so every repeat is bounded.

/** "From:" and the header that follows it, in the languages that are common. */
const FROM = "from|von|de|da|van|fr\u00E5n|fra"
const NEXT =
  "sent|date|to|gesendet|datum|an|envoy\u00E9|\u00E0|enviado|fecha|data|para|inviato|a|verzonden|aan|skickat|till|sendt|til"
/** "On Monday" and "wrote", in the same languages. */
const ON = "on|am|le|el|em|il|op|den"
const WROTE =
  "wrote|schrieb|\u00E9crit|escribi\u00F3|escreveu|scritto|schreef|skrev"

const QUOTES: readonly RegExp[] = [
  // Marked with ">", or the line above one that is.
  /^[ \t]*>/mu,
  /^[^\n]{1,300}:[ \t]*\n(?:[ \t]*\n)?[ \t]*>/mu,
  // A line that says so, or only a rule.
  /^[ \t]*-{2,}[ \t]*(?:original|forwarded) message\b/imu,
  /^[ \t]*_{10,}[ \t]*$/mu,
  // Its headers, written out: the first by itself, or run together with the one below.
  new RegExp(`^[ \\t*]*(?:${FROM})[ \\t]?:[ \\t*]`, "imu"),
  new RegExp(
    `^[ \\t]*\\*?(?:${FROM})[ \\t]*:[^\\n]*\\n(?:[ \\t]*\\n)?[ \\t]*\\*?(?:${NEXT})[ \\t]*:`,
    "imu"
  ),
  // Who wrote it and when, on one line or over two.
  new RegExp(
    `^(?:[ \\t]*(?:${ON})\\b[^\\n]{0,300}\\n)?[^\\n]{0,300}(?<!\\p{L})(?:${WROTE})(?!\\p{L})[^\\n]{0,120}:[ \\t]*$`,
    "imu"
  ),
  /^[^\n]{0,200}<[^\s<>]{1,254}@[^\s<>]{1,254}>[^\n]{0,40}:[ \t]*$/mu,
]

/** The mail up to where it starts to repeat an earlier one, and whether it does. */
export function beforeQuote(mail: string): { text: string; quotes: boolean } {
  const text = mail.replace(/\r\n?/gu, "\n")
  const at = Math.min(
    ...QUOTES.map((quote) => quote.exec(text)?.index ?? text.length)
  )
  return { text: text.slice(0, at), quotes: at < text.length }
}
