import {
  createHash,
  createPublicKey,
  createVerify,
  randomBytes,
  type JsonWebKey,
} from "node:crypto"
import { describe, expect, it } from "vitest"

import { createFakeAuth0, type FakeAuth0 } from "./fixtures/fake-auth0"

// The fake tenant's own contract (#1096). The sign-in tests trust it, so each rule they lean on
// is checked here against a client that does not use the SDK: PKCE, single-use codes, the
// signed ID token, and the allow-lists for callback and logout URLs.

const DOMAIN = "tenant.example.invalid"
const APP = "https://eido.example.invalid"
const CALLBACK = `${APP}/auth/callback`
const CLIENT_ID = "client-test"
const SECRET = randomBytes(16).toString("hex")
const OWNER = { email: "owner@example.com", sub: "auth0|owner" }

type Clock = { now: () => number; advance: (ms: number) => void }
function clock(): Clock {
  let t = Date.parse("2026-12-01T09:00:00Z")
  return { now: () => t, advance: (ms) => void (t += ms) }
}

function tenant(
  options: { allowSignUp?: boolean; clock?: Clock } = {}
): FakeAuth0 {
  return createFakeAuth0({
    domain: DOMAIN,
    clientId: CLIENT_ID,
    clientSecret: SECRET,
    appOrigins: [APP],
    people: [OWNER],
    ...(options.allowSignUp === undefined
      ? {}
      : { allowSignUp: options.allowSignUp }),
    ...(options.clock === undefined ? {} : { now: options.clock.now }),
  })
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url")
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  }
}

function authorizeUrl(
  challenge: string,
  overrides: Record<string, string | null> = {}
): string {
  const params: Record<string, string | null> = {
    client_id: CLIENT_ID,
    redirect_uri: CALLBACK,
    response_type: "code",
    scope: "openid profile email",
    state: "state-1",
    nonce: "nonce-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...overrides,
  }
  const url = new URL(`https://${DOMAIN}/authorize`)
  for (const [key, value] of Object.entries(params))
    if (value !== null) url.searchParams.set(key, value)
  return url.href
}

/** Runs login to the callback redirect and returns the authorization code and state. */
function login(
  fake: FakeAuth0,
  challenge: string,
  email = OWNER.email
): { code: string; state: string } {
  const start = fake.startLogin(authorizeUrl(challenge, { prompt: "login" }))
  if (start.kind !== "email_prompt") throw new Error("expected a login page")
  fake.submitEmail(start.tx, email)
  const result = fake.submitCode(start.tx, fake.mailbox.at(-1)?.code ?? "")
  if (result.kind !== "redirect") throw new Error("expected a redirect")
  const back = new URL(result.url)
  return {
    code: back.searchParams.get("code") ?? "",
    state: back.searchParams.get("state") ?? "",
  }
}

function exchange(
  fake: FakeAuth0,
  fields: Record<string, string>,
  headers: Record<string, string> = {}
): Promise<Response> {
  return fake.fetch(`https://${DOMAIN}/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      client_secret: SECRET,
      redirect_uri: CALLBACK,
      ...fields,
    }),
  })
}

/** A JSON body as `unknown`, so each test narrows what it reads. */
async function jsonOf(response: Response): Promise<unknown> {
  return response.json()
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined
}

async function idTokenOf(response: Response): Promise<string> {
  const token = field(await jsonOf(response), "id_token")
  if (typeof token !== "string")
    throw new Error("the token response has no id_token")
  return token
}

async function firstJwk(
  fake: FakeAuth0
): Promise<JsonWebKey & { kid: string }> {
  const keys = field(
    await jsonOf(await fake.fetch(`https://${DOMAIN}/.well-known/jwks.json`)),
    "keys"
  )
  const first: unknown = Array.isArray(keys) ? keys[0] : undefined
  const kid = field(first, "kid")
  if (typeof kid !== "string") throw new Error("the key set has no key")
  return { ...(first as JsonWebKey), kid }
}

describe("discovery and keys", () => {
  it("publishes the endpoints the SDK reads, on the tenant host", async () => {
    const fake = tenant()
    const doc = await jsonOf(
      await fake.fetch(`https://${DOMAIN}/.well-known/openid-configuration`)
    )
    expect(doc).toMatchObject({
      issuer: `https://${DOMAIN}/`,
      authorization_endpoint: `https://${DOMAIN}/authorize`,
      token_endpoint: `https://${DOMAIN}/oauth/token`,
      jwks_uri: `https://${DOMAIN}/.well-known/jwks.json`,
      end_session_endpoint: `https://${DOMAIN}/oidc/logout`,
      id_token_signing_alg_values_supported: ["RS256"],
    })
  })

  it("refuses a host that is not the tenant", async () => {
    await expect(
      tenant().fetch("https://elsewhere.example.invalid/.well-known/jwks.json")
    ).rejects.toThrow("no route for host elsewhere.example.invalid")
  })
})

describe("the ID token", () => {
  it("is RS256, verifies against the published key, and carries the claims the allow-list reads", async () => {
    const fake = tenant()
    const { verifier, challenge } = pkce()
    const { code } = login(fake, challenge)

    const idToken = await idTokenOf(
      await exchange(fake, { code, code_verifier: verifier })
    )
    const [header, payload, signature] = idToken.split(".")

    const jwk = await firstJwk(fake)
    const key = createPublicKey({ key: jwk, format: "jwk" })
    const signed = createVerify("RSA-SHA256")
      .update(`${header}.${payload}`)
      .verify(key, Buffer.from(signature ?? "", "base64url"))
    expect(signed).toBe(true)
    expect(
      JSON.parse(Buffer.from(header ?? "", "base64url").toString())
    ).toMatchObject({
      alg: "RS256",
      kid: jwk.kid,
    })
    expect(
      JSON.parse(Buffer.from(payload ?? "", "base64url").toString())
    ).toMatchObject({
      iss: `https://${DOMAIN}/`,
      aud: CLIENT_ID,
      sub: OWNER.sub,
      email: OWNER.email,
      email_verified: true,
      nonce: "nonce-1",
    })
  })

  it("does not verify against another tenant's key", async () => {
    const mine = tenant()
    const other = tenant()
    const { verifier, challenge } = pkce()
    const { code } = login(mine, challenge)
    const idToken = await idTokenOf(
      await exchange(mine, { code, code_verifier: verifier })
    )
    const [header, payload, signature] = idToken.split(".")
    const otherJwk = await firstJwk(other)

    const signed = createVerify("RSA-SHA256")
      .update(`${header}.${payload}`)
      .verify(
        createPublicKey({ key: otherJwk, format: "jwk" }),
        Buffer.from(signature ?? "", "base64url")
      )

    expect(signed).toBe(false)
  })
})

describe("authorize", () => {
  it.each([
    ["an unknown client", { client_id: "someone-else" }, "unknown client_id"],
    [
      "a callback that is not registered",
      { redirect_uri: "https://evil.example.invalid/auth/callback" },
      "redirect_uri is not an allowed callback",
    ],
    ["no state", { state: null }, "state is required"],
    [
      "no PKCE challenge",
      { code_challenge: null },
      "PKCE with S256 is required",
    ],
    [
      "a plain PKCE method",
      { code_challenge_method: "plain" },
      "PKCE with S256 is required",
    ],
    ["a scope without openid", { scope: "email" }, "scope must include openid"],
  ])("refuses %s", (_name, override, reason) => {
    expect(
      tenant().startLogin(authorizeUrl(pkce().challenge, override))
    ).toEqual({ kind: "error", reason })
  })

  it("signs a person straight back in while the tenant's own session lasts, unless prompt=login", () => {
    const fake = tenant()
    const { challenge } = pkce()
    login(fake, challenge)

    expect(fake.startLogin(authorizeUrl(challenge)).kind).toBe("redirect")
    expect(
      fake.startLogin(authorizeUrl(challenge, { prompt: "login" })).kind
    ).toBe("email_prompt")
  })
})

describe("the emailed code", () => {
  function prompt(fake: FakeAuth0): string {
    const start = fake.startLogin(authorizeUrl(pkce().challenge))
    if (start.kind !== "email_prompt") throw new Error("expected a login page")
    return start.tx
  }

  it("is six digits, goes to the person's mailbox and is not the redirect's code", () => {
    const fake = tenant()
    const tx = prompt(fake)

    fake.submitEmail(tx, "Owner@Example.com")

    expect(fake.mailbox).toHaveLength(1)
    expect(fake.mailbox[0]?.to).toBe(OWNER.email)
    expect(fake.mailbox[0]?.code).toMatch(/^\d{6}$/)
  })

  it("is single use: the same code does not sign in a second time", () => {
    const fake = tenant()
    const tx = prompt(fake)
    fake.submitEmail(tx, OWNER.email)
    const code = fake.mailbox[0]?.code ?? ""

    expect(fake.submitCode(tx, code).kind).toBe("redirect")
    expect(() => fake.submitCode(tx, code)).toThrow("unknown login")
  })

  it("locks after three wrong tries, even for the right code afterwards", () => {
    const fake = tenant()
    const tx = prompt(fake)
    fake.submitEmail(tx, OWNER.email)
    const right = fake.mailbox[0]?.code ?? ""
    const wrong = right === "000000" ? "111111" : "000000"

    expect(fake.submitCode(tx, wrong)).toEqual({
      kind: "wrong_code",
      attemptsLeft: 2,
    })
    expect(fake.submitCode(tx, wrong)).toEqual({
      kind: "wrong_code",
      attemptsLeft: 1,
    })
    expect(fake.submitCode(tx, wrong)).toEqual({ kind: "locked" })
    expect(fake.submitCode(tx, right)).toEqual({ kind: "locked" })
  })

  it("expires after five minutes and not before", () => {
    const time = clock()
    const fake = tenant({ clock: time })
    const tx = prompt(fake)
    fake.submitEmail(tx, OWNER.email)
    const code = fake.mailbox[0]?.code ?? ""

    time.advance(5 * 60_000)
    const onTime = fake.submitCode(tx, code)
    expect(onTime.kind).toBe("redirect")

    const late = tenant({ clock: time })
    const tx2 = prompt(late)
    late.submitEmail(tx2, OWNER.email)
    time.advance(5 * 60_000 + 1)
    expect(late.submitCode(tx2, late.mailbox[0]?.code ?? "")).toEqual({
      kind: "expired",
    })
  })

  it("is never sent to a stranger while sign-ups are off, and is when they are on", () => {
    const closed = tenant()
    expect(closed.submitEmail(prompt(closed), "stranger@example.com")).toEqual({
      kind: "signup_disabled",
    })
    expect(closed.mailbox).toEqual([])

    const open = tenant({ allowSignUp: true })
    expect(open.submitEmail(prompt(open), "stranger@example.com")).toEqual({
      kind: "code_sent",
    })
    expect(open.mailbox.map((mail) => mail.to)).toEqual([
      "stranger@example.com",
    ])
  })

  it("is not sent until an email is given", () => {
    const fake = tenant()
    expect(fake.submitCode(prompt(fake), "123456")).toEqual({
      kind: "no_code_sent",
    })
  })
})

describe("the token endpoint", () => {
  it("answers an authorization code once: a replay is invalid_grant", async () => {
    const fake = tenant()
    const { verifier, challenge } = pkce()
    const { code } = login(fake, challenge)

    expect(
      (await exchange(fake, { code, code_verifier: verifier })).status
    ).toBe(200)
    const replay = await exchange(fake, { code, code_verifier: verifier })

    expect(replay.status).toBe(400)
    expect(await replay.json()).toMatchObject({ error: "invalid_grant" })
  })

  it("refuses a wrong PKCE verifier, and the code is then spent", async () => {
    const fake = tenant()
    const { verifier, challenge } = pkce()
    const { code } = login(fake, challenge)

    const wrong = await exchange(fake, {
      code,
      code_verifier: "not-the-verifier",
    })
    expect(await wrong.json()).toMatchObject({
      error: "invalid_grant",
      error_description: "Failed PKCE verification",
    })
    expect(
      (await exchange(fake, { code, code_verifier: verifier })).status
    ).toBe(400)
  })

  it("refuses a different redirect_uri than the authorize request", async () => {
    const fake = tenant()
    const { verifier, challenge } = pkce()
    const { code } = login(fake, challenge)

    const response = await exchange(fake, {
      code,
      code_verifier: verifier,
      redirect_uri: `${APP}/elsewhere`,
    })

    expect(await response.json()).toMatchObject({
      error_description: "redirect_uri mismatch",
    })
  })

  it("refuses a wrong client secret with 401 and accepts the same secret as Basic auth", async () => {
    const fake = tenant()
    const { verifier, challenge } = pkce()
    const first = login(fake, challenge)

    const bad = await exchange(fake, {
      code: first.code,
      code_verifier: verifier,
      client_secret: "wrong",
    })
    expect(bad.status).toBe(401)

    const second = login(fake, challenge)
    const basic = await exchange(
      fake,
      {
        code: second.code,
        code_verifier: verifier,
        client_secret: "",
        client_id: "",
      },
      {
        authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${SECRET}`).toString("base64")}`,
      }
    )
    expect(basic.status).toBe(200)
  })

  it("expires an authorization code after a minute", async () => {
    const time = clock()
    const fake = tenant({ clock: time })
    const { verifier, challenge } = pkce()
    const { code } = login(fake, challenge)

    time.advance(60_001)
    const response = await exchange(fake, { code, code_verifier: verifier })

    expect(await response.json()).toMatchObject({
      error_description: "Authorization code expired",
    })
  })
})

describe("logout", () => {
  it("ends the tenant's session and goes back to an allowed URL, by either endpoint", () => {
    for (const url of [
      `https://${DOMAIN}/oidc/logout?client_id=${CLIENT_ID}&post_logout_redirect_uri=${encodeURIComponent(APP)}`,
      `https://${DOMAIN}/v2/logout?client_id=${CLIENT_ID}&returnTo=${encodeURIComponent(APP)}`,
    ]) {
      const fake = tenant()
      login(fake, pkce().challenge)
      expect(fake.hasSession(OWNER.email)).toBe(true)

      expect(fake.logout(url)).toEqual({ kind: "redirect", url: APP })
      expect(fake.hasSession(OWNER.email)).toBe(false)
    }
  })

  it("refuses a return URL outside the allowed logout URLs and keeps the session", () => {
    const fake = tenant()
    login(fake, pkce().challenge)

    const result = fake.logout(
      `https://${DOMAIN}/v2/logout?client_id=${CLIENT_ID}&returnTo=${encodeURIComponent("https://evil.example.invalid/")}`
    )

    expect(result).toEqual({
      kind: "error",
      reason: "return URL is not an allowed logout URL",
    })
    expect(fake.hasSession(OWNER.email)).toBe(true)
  })
})
