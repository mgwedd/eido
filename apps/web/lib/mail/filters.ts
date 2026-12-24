/** What the Mail page shows, all of it in the URL so a reload or a Back keeps it. */
export interface MailFilters {
  q: string
  account: string
  person: string
  /** First and last calendar day, `YYYY-MM-DD`, both included. */
  from: string
  to: string
  unread: boolean
  texts: boolean
  attachment: boolean
}

export interface MailLocation {
  filters: MailFilters
  /** The document id of the open item, or null for the list alone. */
  doc: string | null
}

const TEXT_KEYS = ["q", "account", "person", "from", "to"] as const
const FLAG_KEYS = ["unread", "texts", "attachment"] as const
const DAY = /^\d{4}-\d{2}-\d{2}$/

export const NO_FILTERS: MailFilters = {
  q: "",
  account: "",
  person: "",
  from: "",
  to: "",
  unread: false,
  texts: false,
  attachment: false,
}

export function readLocation(
  params: Pick<URLSearchParams, "get">
): MailLocation {
  const text = (key: string) => params.get(key) ?? ""
  const day = (key: string) => (DAY.test(text(key)) ? text(key) : "")
  const doc = text("doc")
  return {
    filters: {
      q: text("q"),
      account: text("account"),
      person: text("person"),
      from: day("from"),
      to: day("to"),
      unread: text("unread") === "1",
      texts: text("texts") === "1",
      attachment: text("attachment") === "1",
    },
    doc: doc === "" ? null : doc,
  }
}

/** The filters as `GET /mail` takes them: only the ones that are set, text trimmed. */
export function filterParams(filters: MailFilters): URLSearchParams {
  const params = new URLSearchParams()
  for (const key of TEXT_KEYS) {
    const value = filters[key].trim()
    if (value !== "") params.set(key, value)
  }
  for (const key of FLAG_KEYS) if (filters[key]) params.set(key, "1")
  return params
}

/** The page's address for a location. The search text keeps its spaces while it is being typed. */
export function mailUrl({ filters, doc }: MailLocation): string {
  const params = filterParams(filters)
  if (filters.q !== "") params.set("q", filters.q)
  if (doc !== null) params.set("doc", doc)
  const query = params.toString()
  return query === "" ? "/mail" : `/mail?${query}`
}

export function isFiltered(filters: MailFilters): boolean {
  return filterParams(filters).size > 0
}
