import { formatCount, type Facts } from "./answer"

// The text a streamed Ask shows while the model is still writing. It is provisional: the checked
// answer (`AskResult`) arrives last and replaces it. Citations are validated against the context
// pack only on the finished answer, and the allocated source tags exist only after that, so a
// citation tag never appears in provisional text. A count placeholder is shown as the number code
// computed for it, never as the model's own figure.

/** A `[M12]` tag or a `{searched}` placeholder is never longer than this. */
const MAX_MARKER_CHARS = 16

/**
 * The part of `raw` safe to show: counts substituted, citation tags removed, and no half-written
 * marker (an open `[` or `{` whose close has not arrived yet). It ends without trailing
 * whitespace, so a longer `raw` only ever extends the result: the space before a tag that is not
 * closed yet is never shown and then taken back.
 */
export function provisionalText(raw: string, facts: Facts): string {
  let end = raw.length
  for (const [open, close] of [
    ["[", "]"],
    ["{", "}"],
  ] as const) {
    const start = raw.lastIndexOf(open)
    if (
      start !== -1 &&
      raw.indexOf(close, start) === -1 &&
      raw.length - start <= MAX_MARKER_CHARS
    )
      end = Math.min(end, start)
  }
  return raw
    .slice(0, end)
    .replace(/ ?\[M\d+\]/g, "")
    .replace(/\{(matches|read|searched)\}/g, (_, name: string) =>
      formatCount(
        name === "matches"
          ? facts.matches
          : name === "read"
            ? facts.read
            : facts.searched
      )
    )
    .trimEnd()
}

/**
 * Feeds the model's reply to `emit` as provisional text. `push` takes each piece the model
 * writes; `emit` hears only the new part of what `provisionalText` shows.
 */
export function createProvisionalStream(
  facts: Facts,
  emit: (text: string) => void
): { push: (delta: string) => void } {
  let raw = ""
  let shown = ""
  return {
    push(delta) {
      raw += delta
      const view = provisionalText(raw, facts)
      // The view only grows. A view that does not extend what was shown is not sent: the
      // checked answer replaces everything at the end.
      if (view.length > shown.length && view.startsWith(shown)) {
        emit(view.slice(shown.length))
        shown = view
      }
    },
  }
}
