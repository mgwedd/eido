import { sign } from "node:crypto"
import { WEB_SESSION_COOKIE, generateWebSessionKeyPair } from "@eido/gate"
import { serveDataPlane } from "../main"
import type { CoreApiConfig, DataPlane } from "../main"
import type { GateSessions } from "./caller-role"
import type { CoreApi } from "./listen"

// A signed-in owner for tests that go through core's listener: the gate's half of the session, and
// the cookie the browser would carry. The token is signed here by hand, from the format the gate
// documents, rather than with the gate's own signer.

const keys = generateWebSessionKeyPair()

/** A gate session token over `claims`, by default the owner's from a minute ago for ten minutes. */
export function sessionToken(
  claims: Record<string, unknown> = {},
  privateKey = keys.privateKey
): string {
  const now = Math.floor(Date.now() / 1000)
  const part = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url")
  const text = `${part({ alg: "EdDSA", typ: "JWT" })}.${part({
    sub: "owner",
    role: "owner",
    iat: now - 60,
    exp: now + 600,
    ...claims,
  })}`
  return `${text}.${sign(null, Buffer.from(text), privateKey).toString("base64url")}`
}

/** A gate that signed the tokens above and says that every session runs. */
export const RUNNING: GateSessions = {
  key: () => Promise.resolve(keys.publicKeyRaw),
  check: () => Promise.resolve("runs"),
}

const ownerCookie = () => `${WEB_SESSION_COOKIE}=${sessionToken()}`
/** The header of a signed-in owner's request. */
export const OWNER_COOKIE = ownerCookie()

/** `fetch`, signed in as the owner by the clock as it is then, which a test may set. */
export const ownerFetch = (
  url: string,
  init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> } = {}
): Promise<Response> =>
  fetch(url, { ...init, headers: { ...init.headers, cookie: ownerCookie() } })

/** `serveDataPlane`, with a gate that knows the owner's session. */
export function serveSignedIn(
  plane: DataPlane,
  config: CoreApiConfig
): Promise<CoreApi> {
  Object.assign(plane.settings, {
    webSessionKey: () => Promise.resolve({ publicKey: keys.publicKeyRaw }),
    webSessionLive: () => Promise.resolve({ live: true }),
  } satisfies Partial<DataPlane["settings"]>)
  return serveDataPlane(plane, config)
}
