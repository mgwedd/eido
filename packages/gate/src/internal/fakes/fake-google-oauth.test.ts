import { describe, expect, test } from "vitest"
import { GOOGLE_TOKEN_URL } from "../oauth-refresh"
import {
  ACCESS_TOKEN_LIFETIME_MS,
  createFakeClock,
  createFakeGoogleOAuth,
  TESTING_REFRESH_LIFETIME_MS,
} from "./fake-google-oauth.test-support"

const TESTING = {
  clientId: "synthetic-testing-client",
  clientSecret: "synthetic-testing-secret",
  status: "testing",
} as const
const PRODUCTION = {
  clientId: "synthetic-production-client",
  clientSecret: "synthetic-production-secret",
  status: "production",
} as const

function setup() {
  const clock = createFakeClock()
  const google = createFakeGoogleOAuth({
    now: clock.now,
    clients: [TESTING, PRODUCTION],
  })
  const refresh = (
    refreshToken: string,
    client: { clientId: string; clientSecret: string } = TESTING
  ) =>
    google.fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
    })
  const read = (accessToken: string) =>
    google.fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/m1", {
      headers: { authorization: `Bearer ${accessToken}` },
    })
  return { clock, google, refresh, read }
}

describe("a Testing-status client", () => {
  test.each([0, 1, 7])("still refreshes on day %i", async (day) => {
    const { clock, google, refresh } = setup()
    const token = google.issueRefreshToken(TESTING.clientId)
    clock.setDay(day)
    expect((await refresh(token)).status).toBe(200)
  })

  test.each([8, 14, 30])("answers 400 invalid_grant on day %i", async (day) => {
    const { clock, google, refresh } = setup()
    const token = google.issueRefreshToken(TESTING.clientId)
    clock.setDay(day)
    const response = await refresh(token)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: "invalid_grant" })
  })

  test("the seven days are measured from when the token was issued, not from the clock's start", async () => {
    const { clock, google, refresh } = setup()
    clock.setDay(10)
    const token = google.issueRefreshToken(TESTING.clientId)
    clock.advanceMs(TESTING_REFRESH_LIFETIME_MS)
    expect((await refresh(token)).status).toBe(200)
    clock.advanceMs(1)
    expect((await refresh(token)).status).toBe(400)
  })

  test("a refresh does not extend the token's life", async () => {
    const { clock, google, refresh } = setup()
    const token = google.issueRefreshToken(TESTING.clientId)
    clock.setDay(6)
    expect((await refresh(token)).status).toBe(200)
    clock.setDay(8)
    expect((await refresh(token)).status).toBe(400)
  })
})

describe("a production client", () => {
  test.each([0, 1, 8, 14, 30])("still refreshes on day %i", async (day) => {
    const { clock, google, refresh } = setup()
    const token = google.issueRefreshToken(PRODUCTION.clientId)
    clock.setDay(day)
    expect((await refresh(token, PRODUCTION)).status).toBe(200)
  })
})

describe("revocation and bad requests", () => {
  test("a revoked refresh token answers invalid_grant on any client status", async () => {
    const { google, refresh } = setup()
    const token = google.issueRefreshToken(PRODUCTION.clientId)
    google.revokeRefreshToken(token)
    expect((await refresh(token, PRODUCTION)).status).toBe(400)
  })

  test("a refresh token from another client answers invalid_grant", async () => {
    const { google, refresh } = setup()
    const token = google.issueRefreshToken(TESTING.clientId)
    const response = await refresh(token, PRODUCTION)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: "invalid_grant" })
  })

  test("a wrong client secret answers 401 invalid_client, not invalid_grant", async () => {
    const { google, refresh } = setup()
    const token = google.issueRefreshToken(TESTING.clientId)
    const response = await refresh(token, {
      clientId: TESTING.clientId,
      clientSecret: "synthetic-other-secret",
    })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "invalid_client" })
  })

  test("another grant type is invalid_request", async () => {
    const { google } = setup()
    const response = await google.fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({
        client_id: TESTING.clientId,
        client_secret: TESTING.clientSecret,
        grant_type: "authorization_code",
      }),
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "invalid_request" })
  })
})

describe("the API behind it", () => {
  test("accepts a fresh access token, refuses it an hour on, and refuses an unknown one", async () => {
    const { clock, google, refresh, read } = setup()
    const token = google.issueRefreshToken(TESTING.clientId)
    const issued: unknown = await (await refresh(token)).json()
    const accessToken =
      typeof issued === "object" &&
      issued !== null &&
      "access_token" in issued &&
      typeof issued.access_token === "string"
        ? issued.access_token
        : ""
    expect(accessToken).not.toBe("")
    expect(await (await read(accessToken)).text()).toBe(google.apiBody)
    clock.advanceMs(ACCESS_TOKEN_LIFETIME_MS)
    expect((await read(accessToken)).status).toBe(401)
    expect((await read("synthetic-unknown")).status).toBe(401)
  })

  test("a host it does not serve is an error, so a test cannot reach the internet by mistake", async () => {
    const { google } = setup()
    await expect(google.fetch("https://example.com/")).rejects.toThrow(
      "no route for example.com"
    )
  })
})
