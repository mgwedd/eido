// A fake Gmail REST API for the account-day harness (#1096): the read endpoints core's Gmail
// client calls, over a fixed mailbox, and a record of every request so a test can see a write
// that nobody approved. Plugged into `createFakeGoogleOAuth({ api })`, so it answers only a
// request that carries an access token the fake Google issued and has not expired.
// Test support only. Every address and id is synthetic.

export type FakeGmailMessage = {
  id: string
  threadId: string
  /** The RFC 5322 bytes. */
  raw: Buffer
}

export type FakeGmailRequest = { method: string; path: string }

export type FakeGmailApi = {
  api: (url: URL, init: RequestInit | undefined) => Response
  requests: readonly FakeGmailRequest[]
  /** Requests that are not reads: nothing in the harness is meant to send one. */
  writes: () => readonly FakeGmailRequest[]
}

const USER = "/gmail/v1/users/me"
const INTERNAL_DATE = String(Date.parse("2026-03-02T08:00:00.000Z"))

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status })

/** An INBOX of `messages`, at history id `historyId`, with no history to replay. */
export function createFakeGmailApi(options: {
  emailAddress: string
  historyId?: string
  messages: readonly FakeGmailMessage[]
}): FakeGmailApi {
  const historyId = options.historyId ?? "1000"
  const requests: FakeGmailRequest[] = []
  const byId = new Map(options.messages.map((m) => [m.id, m]))

  const api = (url: URL, init: RequestInit | undefined): Response => {
    const method = init?.method ?? "GET"
    requests.push({ method, path: url.pathname })
    if (method !== "GET") return json({ error: { code: 405 } }, 405)
    if (url.pathname === `${USER}/profile`)
      return json({ emailAddress: options.emailAddress, historyId })
    if (url.pathname === `${USER}/messages`)
      return json({
        messages: options.messages.map((m) => ({
          id: m.id,
          threadId: m.threadId,
        })),
      })
    if (url.pathname === `${USER}/history`) return json({ historyId })
    const message = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(
      url.pathname
    )
    const found = message?.[1] === undefined ? undefined : byId.get(message[1])
    if (found !== undefined)
      return json({
        id: found.id,
        threadId: found.threadId,
        labelIds: ["INBOX"],
        historyId,
        internalDate: INTERNAL_DATE,
        raw: found.raw.toString("base64url"),
      })
    return json({ error: { code: 404 } }, 404)
  }

  return {
    api,
    requests,
    writes: () => requests.filter((r) => r.method !== "GET"),
  }
}
