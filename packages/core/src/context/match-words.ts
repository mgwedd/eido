import { COMMON_STOP_WORDS } from "@eido/schemas"

// Word matching shared by the Todos and Events blocks of a proposal pack: a request and an item
// title match on the words they share, lowercase, with stop words removed.

/** The common stop words plus `extra`, the words every request about one kind of item holds. */
export function stopWords(extra: string): ReadonlySet<string> {
  return new Set(`${COMMON_STOP_WORDS} ${extra}`.split(" "))
}

/** The distinct lowercase words of `text`, letters and digits only, without `stop`. */
export function matchWords(
  text: string,
  stop: ReadonlySet<string>
): Set<string> {
  const found = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  return new Set(found.filter((w) => !stop.has(w)))
}
