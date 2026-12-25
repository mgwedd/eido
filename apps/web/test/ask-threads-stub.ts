import type {
  CoreApiConversationGet,
  CoreApiConversationList,
} from "@eido/schemas"
import { validateCoreApiAskRequest } from "@eido/schemas"

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  return input.url
}

/**
 * Answers what the chat asks for on open: the thread list, the main chat's stored conversation and
 * whether a recovery was started (it says no). Everything else goes to `fetcher`. By default core knows no thread and has
 * stored nothing for Main.
 */
export function withAskThreads(
  fetcher: typeof fetch,
  threads: {
    list?: CoreApiConversationList
    conversations?: Readonly<Record<string, CoreApiConversationGet>>
  } = {}
): typeof fetch {
  const list = threads.list ?? { conversations: [], nextOffset: null }
  const conversations = threads.conversations ?? {}
  return (input, init) => {
    const url = urlOf(input)
    if (url.startsWith("/api/core/conversations?limit="))
      return Promise.resolve(Response.json(list))
    if (url === "/api/gate/passkey/status")
      return Promise.resolve(new Response(null, { status: 404 }))
    const id = /^\/api\/core\/conversations\/([^/?]+)$/.exec(url)?.[1]
    const stored = id === undefined ? undefined : conversations[id]
    if (stored !== undefined) return Promise.resolve(Response.json(stored))
    if (id === "ask")
      return Promise.resolve(new Response(null, { status: 404 }))
    return fetcher(input, init)
  }
}

/** What a request to core asked, without the random name it can be stopped by. */
export function askedWith(init: RequestInit | undefined): object {
  const checked = validateCoreApiAskRequest(
    typeof init?.body === "string" ? JSON.parse(init.body) : undefined
  )
  if (!checked.ok) throw new Error("not a question core would take")
  const { askId, ...asked } = checked.value
  if (askId === undefined) throw new Error("a question nothing can stop")
  return asked
}
