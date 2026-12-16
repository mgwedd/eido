import type {
  CoreApiConversationGet,
  CoreApiConversationList,
} from "@eido/schemas"

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  return input.url
}

/**
 * Answers the thread requests the Ask page makes on open: the thread list, and the Main thread's
 * stored conversation. Everything else goes to `fetcher`. By default core knows no thread and has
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
    const id = /^\/api\/core\/conversations\/([^/?]+)$/.exec(url)?.[1]
    const stored = id === undefined ? undefined : conversations[id]
    if (stored !== undefined) return Promise.resolve(Response.json(stored))
    if (id === "ask")
      return Promise.resolve(new Response(null, { status: 404 }))
    return fetcher(input, init)
  }
}
