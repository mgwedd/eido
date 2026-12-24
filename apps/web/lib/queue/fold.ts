// Where a long text is folded, and the words that say what the fold holds.

const LINES = 8
const CHARS = 600

/** Folding away a line or a few words costs more than it saves. */
const SLACK_LINES = 2
const SLACK_CHARS = 120

export type Folded = {
  head: string
  /** "12 more lines", or characters when the rest is one long line. */
  rest: string
}

const count = (n: number, one: string) =>
  `${n.toLocaleString("en-US")} more ${one}${n === 1 ? "" : "s"}`

/** The first lines of a long text and how much is left; null when it is short enough to show whole. */
export function foldText(text: string): Folded | null {
  const lines = text.split("\n")
  if (lines.length <= LINES + SLACK_LINES && text.length <= CHARS + SLACK_CHARS)
    return null
  let head = lines.slice(0, LINES).join("\n")
  if (head.length > CHARS) {
    const cut = head.slice(0, CHARS)
    const space = cut.search(/\s\S*$/u)
    head = space > 0 ? cut.slice(0, space) : cut
    // Never half of a character that takes two units.
    if (/[\uD800-\uDBFF]$/u.test(head)) head = head.slice(0, -1)
  }
  const left = text.slice(head.length)
  const lineCount = left.replace(/^\n/, "").split("\n").length
  return {
    head,
    rest:
      lineCount > 1
        ? count(lineCount, "line")
        : count(left.length, "character"),
  }
}

const LIST = 5

/** The first five of a long list; null when it is short enough to show whole. */
export function foldList(
  items: readonly string[]
): { head: readonly string[]; rest: string } | null {
  if (items.length <= LIST) return null
  return {
    head: items.slice(0, LIST),
    rest: `${String(items.length - LIST)} more`,
  }
}

const UNITS = ["bytes", "KB", "MB", "GB"] as const

/** "2.4 MB", in thousands as the Mac counts. */
export function fileSize(bytes: number): string {
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000
    unit += 1
  }
  const shown = unit === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)
  return `${String(shown)} ${UNITS[unit] ?? "bytes"}`
}
