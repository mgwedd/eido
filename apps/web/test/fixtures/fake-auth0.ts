import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  randomInt,
  type KeyObject,
} from "node:crypto"

// A fake Auth0 tenant for tests (#1096): the OIDC endpoints the web app's SDK calls over fetch
// (discovery, JWKS, token) and the Universal Login steps a browser walks (authorize, an emailed
// one-time code, logout). Passwordless email, as docs/auth0-setup.md configures it, with public
// sign-ups off. Synthetic hosts and people only, keys generated per instance; imported by tests only
// (`web-test-fixtures-are-test-only`).
//
// What it models is what the app depends on: the code is single use, expires, and locks after
// three wrong tries; the authorization code is single use and bound to the PKCE verifier, the
// redirect URI and the client; the ID token is RS256, signed with a key published in the JWKS,
// carries the request's nonce, and has the email and email_verified claims the allow-list reads.
// What it cannot show is how the real tenant behaves; docs/auth0-setup.md lists those checks.

/** One person known to the tenant. */
export type FakeAuth0Person = {
  readonly email: string
  readonly sub: string
  readonly emailVerified?: boolean
}

export type FakeAuth0Options = {
  /** The tenant host, as in AUTH0_DOMAIN. */
  readonly domain: string
  readonly clientId: string
  readonly clientSecret: string
  /** The origins Eido is served on, as in APP_BASE_URL: callback and logout URLs are theirs. */
  readonly appOrigins: readonly string[]
  readonly people: readonly FakeAuth0Person[]
  /** Public sign-ups; off in the setup guide, so an unknown email gets no code. */
  readonly allowSignUp?: boolean
  readonly now?: () => number
}

/** An email the tenant sent: the one-time code a person types on the login page. */
export type FakeAuth0Email = {
  readonly to: string
  readonly code: string
  readonly sentAtMs: number
}

export type FakeAuth0Call = {
  readonly method: string
  readonly path: string
}

export type LoginStart =
  | { readonly kind: "email_prompt"; readonly tx: string }
  /** A live Auth0 SSO session: the browser goes straight back with a code. */
  | { readonly kind: "redirect"; readonly url: string }
  | { readonly kind: "error"; readonly reason: string }

export type CodeResult =
  | { readonly kind: "redirect"; readonly url: string }
  | { readonly kind: "wrong_code"; readonly attemptsLeft: number }
  | { readonly kind: "locked" }
  | { readonly kind: "expired" }
  | { readonly kind: "no_code_sent" }

export type LogoutResult =
  | { readonly kind: "redirect"; readonly url: string }
  | { readonly kind: "error"; readonly reason: string }

export type FakeAuth0 = {
  readonly issuer: string
  /** Pass to `vi.stubGlobal("fetch", ...)` before the SDK is constructed. */
  readonly fetch: typeof fetch
  readonly mailbox: readonly FakeAuth0Email[]
  readonly calls: readonly FakeAuth0Call[]
  readonly tokenCalls: () => number
  /** The browser arrives at `authorization_endpoint` with the SDK's redirect URL. */
  readonly startLogin: (authorizeUrl: string) => LoginStart
  /** The person types an email on the login page. */
  readonly submitEmail: (
    tx: string,
    email: string
  ) => { readonly kind: "code_sent" } | { readonly kind: "signup_disabled" }
  /** The person types the code from their mail. */
  readonly submitCode: (tx: string, code: string) => CodeResult
  /** The browser follows the SDK's logout redirect (RP-initiated or `/v2/logout`). */
  readonly logout: (logoutUrl: string) => LogoutResult
  readonly hasSession: (email: string) => boolean
}

const CODE_LIFETIME_MS = 5 * 60_000
const AUTH_CODE_LIFETIME_MS = 60_000
const MAX_CODE_ATTEMPTS = 3
const ID_TOKEN_LIFETIME_S = 36_000

type Transaction = {
  readonly redirectUri: string
  readonly state: string
  readonly nonce: string | null
  readonly codeChallenge: string
  email?: string
  code?: { value: string; issuedAtMs: number; attempts: number }
}

type IssuedCode = {
  readonly person: FakeAuth0Person
  readonly redirectUri: string
  readonly nonce: string | null
  readonly codeChallenge: string
  readonly issuedAtMs: number
  used: boolean
}

const b64url = (value: Buffer | string): string =>
  Buffer.from(value).toString("base64url")

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function oauthError(error: string, description: string): Response {
  return json({ error, error_description: description }, 400)
}

function signJwt(
  claims: Record<string, unknown>,
  kid: string,
  key: KeyObject
): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }))
  const payload = b64url(JSON.stringify(claims))
  const signature = createSign("RSA-SHA256")
    .update(`${header}.${payload}`)
    .sign(key)
  return `${header}.${payload}.${b64url(signature)}`
}

function basicCredentials(
  header: string | null
): { id: string; secret: string } | null {
  if (!header?.startsWith("Basic ")) return null
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8")
  const at = decoded.indexOf(":")
  if (at < 0) return null
  return {
    id: decodeURIComponent(decoded.slice(0, at)),
    secret: decodeURIComponent(decoded.slice(at + 1)),
  }
}

export function createFakeAuth0(options: FakeAuth0Options): FakeAuth0 {
  const now = options.now ?? (() => Date.now())
  const host = options.domain
  const issuer = `https://${host}/`
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  })
  const kid = b64url(randomBytes(8))
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid,
    use: "sig",
    alg: "RS256",
  }

  const callbackUrls = options.appOrigins.map(
    (origin) => `${origin.replace(/\/$/, "")}/auth/callback`
  )
  const logoutUrls = options.appOrigins.map((origin) =>
    origin.replace(/\/$/, "")
  )
  const people = new Map(
    options.people.map((p) => [p.email.toLowerCase(), p] as const)
  )
  const mailbox: FakeAuth0Email[] = []
  const calls: FakeAuth0Call[] = []
  const transactions = new Map<string, Transaction>()
  const issued = new Map<string, IssuedCode>()
  /** Auth0's own SSO session cookie, one browser: the signed-in person, if any. */
  let sso: FakeAuth0Person | null = null

  const idTokenFor = (
    person: FakeAuth0Person,
    nonce: string | null
  ): string => {
    const iat = Math.floor(now() / 1000)
    return signJwt(
      {
        iss: issuer,
        sub: person.sub,
        aud: options.clientId,
        iat,
        exp: iat + ID_TOKEN_LIFETIME_S,
        email: person.email,
        email_verified: person.emailVerified ?? true,
        sid: `sid-${person.sub}`,
        ...(nonce === null ? {} : { nonce }),
      },
      kid,
      privateKey
    )
  }

  const issueRedirect = (
    person: FakeAuth0Person,
    tx: Transaction
  ): { readonly kind: "redirect"; readonly url: string } => {
    const code = b64url(randomBytes(24))
    issued.set(code, {
      person,
      redirectUri: tx.redirectUri,
      nonce: tx.nonce,
      codeChallenge: tx.codeChallenge,
      issuedAtMs: now(),
      used: false,
    })
    sso = person
    const url = new URL(tx.redirectUri)
    url.searchParams.set("code", code)
    url.searchParams.set("state", tx.state)
    return { kind: "redirect", url: url.href }
  }

  const token = async (request: Request): Promise<Response> => {
    const form = new URLSearchParams(await request.text())
    const basic = basicCredentials(request.headers.get("authorization"))
    const clientId = basic?.id ?? form.get("client_id")
    const clientSecret = basic?.secret ?? form.get("client_secret")
    if (clientId !== options.clientId || clientSecret !== options.clientSecret)
      return json(
        { error: "access_denied", error_description: "Unauthorized" },
        401
      )
    if (form.get("grant_type") !== "authorization_code")
      return oauthError("unsupported_grant_type", "Only authorization_code.")
    const entry = issued.get(form.get("code") ?? "")
    if (entry === undefined || entry.used)
      return oauthError("invalid_grant", "Invalid authorization code")
    // One try per code: a replay, a wrong verifier or a stale code all burn it.
    entry.used = true
    if (now() - entry.issuedAtMs > AUTH_CODE_LIFETIME_MS)
      return oauthError("invalid_grant", "Authorization code expired")
    if (form.get("redirect_uri") !== entry.redirectUri)
      return oauthError("invalid_grant", "redirect_uri mismatch")
    const verifier = form.get("code_verifier") ?? ""
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    if (verifier === "" || challenge !== entry.codeChallenge)
      return oauthError("invalid_grant", "Failed PKCE verification")
    return json({
      access_token: b64url(randomBytes(24)),
      token_type: "Bearer",
      expires_in: 86_400,
      scope: "openid profile email",
      id_token: idTokenFor(entry.person, entry.nonce),
    })
  }

  const fakeFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.host !== host)
      throw new Error(`fake Auth0: no route for host ${url.host}`)
    calls.push({ method: request.method, path: url.pathname })
    if (url.pathname === "/.well-known/openid-configuration")
      return json({
        issuer,
        authorization_endpoint: `${issuer}authorize`,
        token_endpoint: `${issuer}oauth/token`,
        jwks_uri: `${issuer}.well-known/jwks.json`,
        end_session_endpoint: `${issuer}oidc/logout`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: [
          "client_secret_basic",
          "client_secret_post",
        ],
        grant_types_supported: ["authorization_code"],
        scopes_supported: ["openid", "profile", "email"],
      })
    if (url.pathname === "/.well-known/jwks.json") return json({ keys: [jwk] })
    if (url.pathname === "/oauth/token" && request.method === "POST")
      return token(request)
    return json({ error: "not_found", path: url.pathname }, 404)
  }

  return {
    issuer,
    fetch: fakeFetch,
    mailbox,
    calls,
    tokenCalls: () =>
      calls.filter((c) => c.method === "POST" && c.path === "/oauth/token")
        .length,
    hasSession: (email) => sso?.email.toLowerCase() === email.toLowerCase(),

    startLogin(authorizeUrl) {
      const url = new URL(authorizeUrl)
      if (url.host !== host || url.pathname !== "/authorize")
        return { kind: "error", reason: "not the authorize endpoint" }
      const p = url.searchParams
      if (p.get("client_id") !== options.clientId)
        return { kind: "error", reason: "unknown client_id" }
      const redirectUri = p.get("redirect_uri") ?? ""
      if (!callbackUrls.includes(redirectUri))
        return {
          kind: "error",
          reason: "redirect_uri is not an allowed callback",
        }
      if (p.get("response_type") !== "code")
        return { kind: "error", reason: "response_type must be code" }
      if (!(p.get("scope") ?? "").split(" ").includes("openid"))
        return { kind: "error", reason: "scope must include openid" }
      const state = p.get("state")
      const codeChallenge = p.get("code_challenge")
      if (!state) return { kind: "error", reason: "state is required" }
      if (!codeChallenge || p.get("code_challenge_method") !== "S256")
        return { kind: "error", reason: "PKCE with S256 is required" }
      const tx: Transaction = {
        redirectUri,
        state,
        nonce: p.get("nonce"),
        codeChallenge,
      }
      if (sso !== null && p.get("prompt") !== "login")
        return issueRedirect(sso, tx)
      const id = b64url(randomBytes(12))
      transactions.set(id, tx)
      return { kind: "email_prompt", tx: id }
    },

    submitEmail(txId, email) {
      const tx = transactions.get(txId)
      if (tx === undefined) throw new Error("fake Auth0: unknown login")
      const key = email.trim().toLowerCase()
      if (!people.has(key)) {
        if (options.allowSignUp !== true) return { kind: "signup_disabled" }
        people.set(key, { email: key, sub: `email|${b64url(randomBytes(6))}` })
      }
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0")
      tx.email = key
      tx.code = { value: code, issuedAtMs: now(), attempts: 0 }
      mailbox.push({ to: key, code, sentAtMs: now() })
      return { kind: "code_sent" }
    },

    submitCode(txId, code) {
      const tx = transactions.get(txId)
      if (tx === undefined) throw new Error("fake Auth0: unknown login")
      const sent = tx.code
      if (sent === undefined || tx.email === undefined)
        return { kind: "no_code_sent" }
      if (sent.attempts >= MAX_CODE_ATTEMPTS) return { kind: "locked" }
      if (now() - sent.issuedAtMs > CODE_LIFETIME_MS) return { kind: "expired" }
      if (code !== sent.value) {
        sent.attempts += 1
        return sent.attempts >= MAX_CODE_ATTEMPTS
          ? { kind: "locked" }
          : {
              kind: "wrong_code",
              attemptsLeft: MAX_CODE_ATTEMPTS - sent.attempts,
            }
      }
      const person = people.get(tx.email)
      if (person === undefined) throw new Error("fake Auth0: person vanished")
      // Single use: the same code never signs in twice.
      delete tx.code
      transactions.delete(txId)
      return issueRedirect(person, tx)
    },

    logout(logoutUrl) {
      const url = new URL(logoutUrl)
      if (url.host !== host)
        return { kind: "error", reason: "not the tenant host" }
      const p = url.searchParams
      let target: string | null
      if (url.pathname === "/oidc/logout") {
        if (p.get("client_id") !== options.clientId)
          return { kind: "error", reason: "unknown client_id" }
        target = p.get("post_logout_redirect_uri")
      } else if (url.pathname === "/v2/logout") {
        if (p.get("client_id") !== options.clientId)
          return { kind: "error", reason: "unknown client_id" }
        target = p.get("returnTo")
      } else {
        return { kind: "error", reason: "not a logout endpoint" }
      }
      // Auth0 refuses a return URL that is not in Allowed Logout URLs.
      if (target === null)
        return { kind: "error", reason: "no return URL given" }
      const returnOrigin = new URL(target).origin
      if (!logoutUrls.includes(returnOrigin))
        return {
          kind: "error",
          reason: "return URL is not an allowed logout URL",
        }
      sso = null
      return { kind: "redirect", url: target }
    },
  }
}
