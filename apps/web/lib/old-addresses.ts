import type { ThingKind } from "./things"

/**
 * An address from before the chat, and what it opens now. next.config.ts turns the table into
 * redirects and the chat uses it for links core and the gate still send, so an old bookmark, a
 * notification and a stored link all land on the same card.
 */
type OldAddress = {
  /** Next's path pattern; `:id` is the part that becomes the thing's `id`. */
  path: string
  /** Null opens the chat itself. */
  open: ThingKind | null
  /** Only when the query has this name. The first row that fits an address wins. */
  has?: string
}

export const OLD_ADDRESSES: readonly OldAddress[] = [
  { path: "/queue", open: "waiting" },
  { path: "/ask", has: "search", open: "chats" },
  { path: "/ask", has: "conversation", open: "chats" },
  { path: "/ask", open: null },
  { path: "/activity", open: "done" },
  { path: "/ledger", open: "bills" },
  { path: "/ledger/replies", open: "replies" },
  { path: "/ledger/transactions", open: "money" },
  { path: "/documents", open: "documents" },
  { path: "/documents/collections", open: "collections" },
  { path: "/documents/:id", open: "document" },
  { path: "/connectors", open: "connections" },
  { path: "/profile", open: "you" },
  { path: "/settings", open: "look" },
  { path: "/settings/assistant", open: "access" },
  { path: "/settings/access", open: "access" },
  { path: "/settings/pass", open: "pass" },
  { path: "/settings/drive", open: "drive" },
  { path: "/settings/folders/edit", open: "folders" },
  { path: "/settings/folders/review", open: "folders-review" },
  { path: "/settings/recovery", open: "recovery" },
  { path: "/admin", open: "health" },
  { path: "/admin/connectors", open: "connections" },
  { path: "/admin/connectors/messages", open: "messages" },
  { path: "/admin/connectors/messages/review", open: "messages-review" },
  { path: "/admin/model", open: "model" },
  { path: "/admin/devices", open: "devices" },
  { path: "/admin/inference", open: "model" },
  { path: "/admin/dev", open: "dev" },
]

/** The table as Next's redirects. Next adds the query the old address came with. */
export function oldAddressRedirects(): {
  source: string
  destination: string
  statusCode: 307
  has?: { type: "query"; key: string }[]
}[] {
  return OLD_ADDRESSES.map(({ path, open, has }) => ({
    source: path,
    destination:
      open === null
        ? "/"
        : `/?open=${open}${path.endsWith("/:id") ? "&id=:id" : ""}`,
    statusCode: 307,
    ...(has === undefined ? {} : { has: [{ type: "query", key: has }] }),
  }))
}

/** Where an old address leads, as an address of the chat, or null when it is not one. */
export function chatAddress(url: URL): string | null {
  for (const { path, open, has } of OLD_ADDRESSES) {
    if (has !== undefined && !url.searchParams.has(has)) continue
    const query = new URLSearchParams()
    if (open !== null) query.set("open", open)
    if (path.endsWith("/:id")) {
      const base = path.slice(0, -"/:id".length)
      const id = url.pathname.slice(base.length + 1)
      if (!url.pathname.startsWith(`${base}/`) || !/^[^/]+$/.test(id)) continue
      query.set("id", decodePart(id))
    } else if (url.pathname !== path) continue
    for (const [name, value] of url.searchParams) query.append(name, value)
    return `/${query.size === 0 ? "" : `?${query.toString()}`}${url.hash}`
  }
  return null
}

type HashTarget = { kind: ThingKind; params?: Readonly<Record<string, string>> }

/** The sections the old Settings page had, by their id. */
const SETTINGS_SECTIONS: Readonly<Record<string, HashTarget>> = {
  appearance: { kind: "look" },
  notifications: { kind: "look" },
  devices: { kind: "devices" },
  assistant: { kind: "access" },
  data: { kind: "health" },
  security: { kind: "health" },
  about: { kind: "health" },
  simplefin: { kind: "connections", params: { connector: "simplefin" } },
}

/**
 * A browser keeps the `#part` of an address through a redirect. This says which thing, or which
 * part of it, that names; any other hash changes nothing.
 */
export function hashTarget(kind: ThingKind, hash: string): HashTarget | null {
  const part = decodePart(hash.replace(/^#/, ""))
  if (part === "") return null
  // The old page marked each connection as `connector-<name>`.
  if (kind === "connections")
    return { kind, params: { connector: part.replace(/^connector-/, "") } }
  if (kind === "look" && Object.hasOwn(SETTINGS_SECTIONS, part))
    return SETTINGS_SECTIONS[part] ?? null
  return null
}

function decodePart(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    return ""
  }
}
