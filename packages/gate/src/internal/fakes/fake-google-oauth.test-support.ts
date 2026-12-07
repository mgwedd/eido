import { GOOGLE_TOKEN_URL } from "../oauth-refresh"

// A fake Google token endpoint with a clock you control, in front of a fake API (#1096, #39).
// Test support only: imported by tests, never by app code. Every id, secret and token is synthetic.
//
// What it models, from Google's documentation (read 2026-11-16, see infra/connectors.md):
// - A refresh token issued to a client whose consent screen is in Testing status stops working
//   after seven days; the token endpoint then answers 400 `invalid_grant`.
// - A client in production status has no such expiry. Revocation still gives `invalid_grant`.
// What it does not model, and only a live account shows: whether Google really treats these
// scopes in an unverified production app this way, and the exact day the failure starts.

export const DAY_MS = 86_400_000
/** How long a Testing-status refresh token lives: it answers while its age is at most this. */
export const TESTING_REFRESH_LIFETIME_MS = 7 * DAY_MS
/** An access token lives one hour, as Google's do. */
export const ACCESS_TOKEN_LIFETIME_MS = 3_600_000

export type ConsentStatus = "testing" | "production"

export type FakeClock = {
  now: () => number
  /** Moves the clock to this many days after its start. */
  setDay: (day: number) => void
  advanceMs: (ms: number) => void
}

/** A clock that starts at `startMs` and moves only when the test moves it. */
export function createFakeClock(
  startMs = Date.parse("2026-03-02T09:00:00.000Z")
): FakeClock {
  let current = startMs
  return {
    now: () => current,
    setDay: (day) => {
      current = startMs + day * DAY_MS
    },
    advanceMs: (ms) => {
      current += ms
    },
  }
}

export type FakeGoogleClient = {
  clientId: string
  clientSecret: string
  status: ConsentStatus
}

export type FakeGoogleCall = {
  kind: "token" | "api"
  /** For a token call, the grant's answer; for an API call, the HTTP status. */
  outcome: string
}

export type FakeGoogleOptions = {
  now: () => number
  clients: readonly FakeGoogleClient[]
  /** The API host the fake serves behind the same bearer-token check. */
  apiHost?: string
  /** Answers an API read whose bearer token is good; the default returns `apiBody` as text. */
  api?: (url: URL, init: RequestInit | undefined) => Response
}

type RefreshRecord = { clientId: string; issuedAt: number; revoked: boolean }
type AccessRecord = { expiresAt: number }

export type FakeGoogle = {
  fetch: typeof fetch
  /** Issues a refresh token to a client at the clock's current time, as a consent would. */
  issueRefreshToken: (clientId: string) => string
  /** The user revokes access in their Google account. */
  revokeRefreshToken: (refreshToken: string) => void
  calls: readonly FakeGoogleCall[]
  tokenCalls: () => readonly FakeGoogleCall[]
  /** The body an API read returns when its bearer token is good. */
  apiBody: string
}

const form = (body: unknown): URLSearchParams | undefined => {
  if (body instanceof URLSearchParams) return body
  if (typeof body === "string") return new URLSearchParams(body)
  return undefined
}

const urlOf = (input: Parameters<typeof fetch>[0]): string =>
  input instanceof Request ? input.url : input.toString()

/**
 * Serves `GOOGLE_TOKEN_URL` and, behind the same `fetch`, `https://<apiHost>/...` for reads that
 * carry a bearer access token this fake issued less than an hour ago. Any other host throws, so a
 * test that reaches the real internet by mistake fails.
 */
export function createFakeGoogleOAuth(options: FakeGoogleOptions): FakeGoogle {
  const apiHost = options.apiHost ?? "gmail.googleapis.com"
  const tokenUrl = new URL(GOOGLE_TOKEN_URL)
  const clients = new Map(options.clients.map((c) => [c.clientId, c]))
  const refreshTokens = new Map<string, RefreshRecord>()
  const accessTokens = new Map<string, AccessRecord>()
  const calls: FakeGoogleCall[] = []
  let counter = 0
  const apiBody = "synthetic-message-content"

  const record = (kind: FakeGoogleCall["kind"], outcome: string) => {
    calls.push({ kind, outcome })
  }

  const token = (init: RequestInit | undefined): Response => {
    const params = form(init?.body)
    const client = clients.get(params?.get("client_id") ?? "")
    if (
      init?.method !== "POST" ||
      params === undefined ||
      params.get("grant_type") !== "refresh_token"
    ) {
      record("token", "invalid_request")
      return Response.json({ error: "invalid_request" }, { status: 400 })
    }
    if (
      client === undefined ||
      client.clientSecret !== params.get("client_secret")
    ) {
      record("token", "invalid_client")
      return Response.json({ error: "invalid_client" }, { status: 401 })
    }
    const grant = refreshTokens.get(params.get("refresh_token") ?? "")
    const expired =
      grant !== undefined &&
      client.status === "testing" &&
      options.now() - grant.issuedAt > TESTING_REFRESH_LIFETIME_MS
    if (
      grant === undefined ||
      grant.clientId !== client.clientId ||
      grant.revoked ||
      expired
    ) {
      record("token", "invalid_grant")
      return Response.json(
        {
          error: "invalid_grant",
          error_description: expired
            ? "Token has been expired or revoked."
            : "Bad Request",
        },
        { status: 400 }
      )
    }
    counter += 1
    const accessToken = `synthetic-access-${counter}`
    accessTokens.set(accessToken, {
      expiresAt: options.now() + ACCESS_TOKEN_LIFETIME_MS,
    })
    record("token", "ok")
    return Response.json({
      access_token: accessToken,
      expires_in: ACCESS_TOKEN_LIFETIME_MS / 1000,
      token_type: "Bearer",
    })
  }

  const api = (url: URL, init: RequestInit | undefined): Response => {
    const authorization = new Headers(init?.headers).get("authorization") ?? ""
    const live = accessTokens.get(authorization.replace(/^Bearer /, ""))
    if (live === undefined || live.expiresAt <= options.now()) {
      record("api", "401")
      return new Response(null, { status: 401 })
    }
    record("api", "200")
    if (options.api !== undefined) return options.api(url, init)
    return new Response(apiBody, { headers: { "content-type": "text/plain" } })
  }

  return {
    fetch: (input, init) => {
      const url = new URL(urlOf(input))
      if (url.origin === tokenUrl.origin && url.pathname === tokenUrl.pathname)
        return Promise.resolve(token(init))
      if (url.hostname === apiHost) return Promise.resolve(api(url, init))
      return Promise.reject(new Error(`fake google: no route for ${url.host}`))
    },
    issueRefreshToken: (clientId) => {
      counter += 1
      const refreshToken = `synthetic-refresh-${counter}`
      refreshTokens.set(refreshToken, {
        clientId,
        issuedAt: options.now(),
        revoked: false,
      })
      return refreshToken
    },
    revokeRefreshToken: (refreshToken) => {
      const grant = refreshTokens.get(refreshToken)
      if (grant !== undefined) grant.revoked = true
    },
    calls,
    tokenCalls: () => calls.filter((call) => call.kind === "token"),
    apiBody,
  }
}
