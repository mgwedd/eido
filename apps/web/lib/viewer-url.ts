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
