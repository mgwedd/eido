import type { SourceSpan } from "@eido/schemas"
import type { ThingParams } from "@/lib/things"

export type ViewerSpan =
  | SourceSpan
  | {
      start?: number
      end?: number
      page?: number
      line?: number
    }

/**
 * Builds the URL to view a document in the document viewer, with optional
 * character or page/line span highlights and a `from` return destination.
 */
export function buildViewerUrl(
  documentId: string,
  span?: ViewerSpan | null,
  from?: string
): string {
  const params = new URLSearchParams()
  if (span) {
    if (typeof span.start === "number") params.set("start", String(span.start))
    if (typeof span.end === "number") params.set("end", String(span.end))
    if (typeof span.page === "number") params.set("page", String(span.page))
    if (typeof span.line === "number") params.set("line", String(span.line))
  }
  if (from) {
    params.set("from", from)
  }
  const query = params.toString()
  return query
    ? `/documents/${documentId}?${query}`
    : `/documents/${documentId}`
}

/** What opens a document as a thing, at the place a row was read from. */
export function documentParams(
  documentId: string,
  span?: ViewerSpan | null
): ThingParams {
  const params: Record<string, string> = { id: documentId }
  for (const name of ["start", "end", "page", "line"] as const) {
    const value = span?.[name]
    if (typeof value === "number") params[name] = String(value)
  }
  return params
}

/** The proposal an address from core names (`?intent=`), as the parameters of the thing about it. */
export function intentParams(href: string): ThingParams {
  const intent = new URLSearchParams(href.split("?")[1] ?? "").get("intent")
  return intent === null ? {} : { intent }
}
