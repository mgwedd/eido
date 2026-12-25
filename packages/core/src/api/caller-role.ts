import { createPublicKey, verify } from "node:crypto"
import type { KeyObject } from "node:crypto"
import { WEB_SESSION_COOKIE, verifyWebSession } from "@eido/gate"
import type { CoreApiError } from "@eido/schemas"

// Core's API has no sign-in of its own, and the browser reaches it straight through `tailscale
// serve`, past Next. So the web app (which holds the Auth0 session) signs a short-lived role
// assertion and the browser carries it to core as a cookie. Core holds only the public key: it
// can check an assertion, never make one. Configured (EIDO_CORE_ROLE_PUBLIC_KEY), every
// state-changing request, and each read ROUTE_PERMISSIONS names, needs an assertion that lists
// the permission the route requires.
// Unconfigured (single-owner mode, no Auth0), core behaves as before. See ADR 0010.
//
// The native app has no Auth0 session and signs nothing of its own. It signs in to the gate with
// its Secure Enclave key, and the gate sets `eido_web_session` (#678), an Ed25519 token that names
// the owner. Core accepts that token as an owner assertion, checked against the gate's public key
// (fetched over the data-plane socket, never configured by hand). See ADR 0010 and #1330.

/** The cookie the web app sets with `Path=/api/core; HttpOnly; Secure; SameSite=Strict`. */
export const ROLE_COOKIE = "eido_core_role"

/** What the web app signs: who, which role, and what that role may do, until `exp`. */
export type RoleAssertion = {
  readonly sub: string
  readonly role: "owner" | "assistant"
  readonly permissions: readonly string[]
  /** Seconds since the epoch. */
  readonly exp: number
}

function isRoleAssertion(value: unknown): value is RoleAssertion {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v["sub"] === "string" &&
    (v["role"] === "owner" || v["role"] === "assistant") &&
    Array.isArray(v["permissions"]) &&
    v["permissions"].every((p) => typeof p === "string") &&
    typeof v["exp"] === "number"
  )
}

/**
 * Checks `<payload>.<signature>` (both base64url; the signature is Ed25519 over the payload
 * text) and returns the assertion, or null for a bad signature, malformed payload or a lapsed
 * `exp`.
 */
export function verifyRoleAssertion(
  token: string,
  publicKey: KeyObject,
  nowSeconds: number
): RoleAssertion | null {
  const parts = token.split(".")
  if (parts.length !== 2) return null
  const [payload, signature] = parts as [string, string]
  let valid = false
  try {
    valid = verify(
      null,
      Buffer.from(payload),
      publicKey,
      Buffer.from(signature, "base64url")
    )
  } catch {
    return null
  }
  if (!valid) return null
  let claims: unknown
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
  } catch {
    return null
  }
  if (!isRoleAssertion(claims)) return null
  return claims.exp > nowSeconds ? claims : null
}

/** `value` (base64 of an Ed25519 SPKI public key) as a key; anything else throws. */
export function rolePublicKey(value: string): KeyObject {
  const key = createPublicKey({
    key: Buffer.from(value, "base64"),
    format: "der",
    type: "spki",
  })
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("EIDO_CORE_ROLE_PUBLIC_KEY must be an Ed25519 public key")
  }
  return key
}

/** The value of cookie `name` in a `Cookie` header, or null. */
export function readCookie(header: string | null, name: string): string | null {
  if (header === null) return null
  for (const part of header.split(";")) {
    const eq = part.indexOf("=")
    if (eq !== -1 && part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim()
    }
  }
  return null
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

/** Each guarded route and the permissions that allow it (any one of them). */
const ROUTE_PERMISSIONS: readonly {
  methods: readonly string[]
  path: RegExp
  anyOf: readonly string[]
}[] = [
  { methods: ["PATCH"], path: /^\/profile$/, anyOf: ["profile:update"] },
  { methods: ["PUT"], path: /^\/default-entity$/, anyOf: ["profile:update"] },
  { methods: ["POST"], path: /^\/entities$/, anyOf: ["profile:update"] },
  {
    methods: ["PATCH", "DELETE"],
    path: /^\/entities\/[^/]+$/,
    anyOf: ["profile:update"],
  },
  {
    methods: ["PUT", "DELETE"],
    path: /^\/entity-assignments$/,
    anyOf: ["profile:update"],
  },
  {
    methods: ["POST"],
    path: /^\/connectors\/simplefin\/sync$/,
    anyOf: ["connector:update"],
  },
  {
    methods: ["PUT"],
    path: /^\/connectors\/simplefin\/assignments$/,
    anyOf: ["connector:update"],
  },
  { methods: ["POST"], path: /^\/ask(\/stop)?$/, anyOf: ["ask:query"] },
  // Counts Ask's leanings again from now (#1298); no turn is deleted.
  {
    methods: ["POST"],
    path: /^\/ask\/leanings\/reset$/,
    anyOf: ["ask:query"],
  },
  // A voice turn is an ask: it runs no write, and its proposals still need the owner's signature.
  { methods: ["POST"], path: /^\/voice\/turn$/, anyOf: ["ask:query"] },
  // The text cleaner answers with names from the owner's mail, so only the owner may ask.
  {
    methods: ["POST"],
    path: /^\/clean\/names$/,
    anyOf: ["approval:decide"],
  },
  { methods: ["POST"], path: /^\/replies\/draft$/, anyOf: ["draft:create"] },
  { methods: ["POST"], path: /^\/mail\/archive$/, anyOf: ["draft:create"] },
  {
    // A mark dismisses the sender's open owed replies.
    methods: ["PUT"],
    path: /^\/mail\/senders$/,
    anyOf: ["obligation:resolve"],
  },
  { methods: ["POST"], path: /^\/proposals$/, anyOf: ["ask:query"] },
  // Proposals from the document actions and from Ask answers; the gate still needs the owner's
  // passkey signature to run them.
  {
    methods: ["POST"],
    path: /^\/intents$/,
    anyOf: ["document:update", "ask:query"],
  },
  {
    methods: ["POST"],
    path: /^\/obligations\/[^/]+\/(done|resolve|reopen)$/,
    anyOf: ["obligation:resolve"],
  },
  {
    methods: ["PUT"],
    path: /^\/documents\/[^/]+\/type$/,
    anyOf: ["document:update"],
  },
  {
    methods: ["POST"],
    path: /^\/extractions\/\d+\/confirm$/,
    anyOf: ["document:update"],
  },
  // Proposes a confirm card through the gate; the owner still approves it in the queue.
  {
    methods: ["POST"],
    path: /^\/extractions\/confirm-card$/,
    anyOf: ["document:update"],
  },
  // Creates, renames or archives a collection, or changes its members (#1304). A collection
  // groups documents (document:update) and is made to start a thread over them (ask:query).
  {
    methods: ["POST"],
    path: /^\/collections$/,
    anyOf: ["document:update", "ask:query"],
  },
  {
    methods: ["PATCH"],
    path: /^\/collections\/[^/]+$/,
    anyOf: ["document:update", "ask:query"],
  },
  {
    methods: ["PUT", "DELETE"],
    path: /^\/collections\/[^/]+\/members$/,
    anyOf: ["document:update", "ask:query"],
  },
  // Starts an Ask thread, optionally bound to a collection (#1303). It writes no document.
  { methods: ["POST"], path: /^\/conversations$/, anyOf: ["ask:query"] },
  // Uploads a file to index, or hides an uploaded one (#1302).
  {
    methods: ["POST"],
    path: /^\/uploads(\/[0-9a-f]{64}\/remove)?$/,
    anyOf: ["document:upload"],
  },
  // The access test bench and the password reminder are the owner's (ADR 0023): the bench holds a
  // text and the rules being edited, the reminder names items with a password in them.
  {
    methods: ["POST"],
    path: /^\/access\/try$/,
    anyOf: ["approval:decide"],
  },
  {
    methods: ["GET", "POST"],
    path: /^\/password-notice$/,
    anyOf: ["approval:decide"],
  },
  // Memories are what the owner said about themselves, and they shape every answer (ADR 0026).
  // Reading them is as much the owner's as writing them, so the assistant role gets neither.
  {
    methods: ["GET", "POST", "PATCH", "DELETE"],
    path: /^\/memories(\/[^/]+)?$/,
    anyOf: ["approval:decide"],
  },
  {
    methods: ["POST"],
    path: /^\/memories\/[^/]+\/undo$/,
    anyOf: ["approval:decide"],
  },
  // So is the chat they were said in.
  {
    methods: ["GET"],
    path: /^\/conversations(\/[^/]*)?$/,
    anyOf: ["approval:decide"],
  },
  // An owner-only read: the names of the to-dos waiting approvals are about. Only the person who
  // decides approvals has a use for them, so the assistant role is refused.
  {
    methods: ["GET"],
    path: /^\/things\/todos$/,
    anyOf: ["approval:decide"],
  },
]

/**
 * The permissions that allow `method` on `path` (below the base path), or null when the request
 * changes nothing and no row guards it. A state-changing request no row names gets an empty list:
 * nobody holds it, so a route added without a row here is refused rather than open.
 */
export function permissionsFor(
  method: string,
  path: string
): readonly string[] | null {
  const verb = method.toUpperCase()
  const row = ROUTE_PERMISSIONS.find(
    (r) => r.methods.includes(verb) && r.path.test(path)
  )
  if (row === undefined && SAFE_METHODS.has(verb)) return null
  return row?.anyOf ?? []
}

/** Every permission a route names: what the owner holds, since the owner may do all of it. */
const OWNER_PERMISSIONS: ReadonlySet<string> = new Set(
  ROUTE_PERMISSIONS.flatMap((row) => row.anyOf)
)

/**
 * The gate's web-session public key (raw Ed25519, base64url), or null when it cannot be had. A
 * null is never cached: the next request asks again, so a gate that was down at start is picked
 * up once it answers.
 */
export type WebSessionKey = () => Promise<string | null>

/**
 * Reads the gate's web-session key once and keeps it: the gate's key is stored and never rotates.
 * Calls that arrive together share one fetch. A failed fetch gives null and is tried again.
 */
export function createWebSessionKey(
  fetchKey: () => Promise<string>
): WebSessionKey {
  let known: string | null = null
  let pending: Promise<string | null> | null = null
  return () => {
    if (known !== null) return Promise.resolve(known)
    pending ??= fetchKey()
      .then((key) => {
        known = key
        return key
      })
      .catch(() => null)
      .finally(() => {
        pending = null
      })
    return pending
  }
}

/** The owner a valid `eido_web_session` names, or null for none, a bad one or no key to check. */
async function webSessionOwner(
  request: Request,
  webSessionKey: WebSessionKey | undefined,
  now: () => Date
): Promise<RoleAssertion | null> {
  const token = readCookie(request.headers.get("cookie"), WEB_SESSION_COOKIE)
  if (token === null || webSessionKey === undefined) return null
  const key = await webSessionKey()
  if (key === null) return null
  try {
    const checked = verifyWebSession(token, key, now)
    if (!checked.ok) return null
    return {
      sub: checked.payload.sub,
      role: "owner",
      permissions: [...OWNER_PERMISSIONS],
      exp: checked.payload.exp,
    }
  } catch {
    return null
  }
}

function refusal(
  status: 401 | 403,
  code: "unauthenticated" | "forbidden",
  message: string
): Response {
  const body: CoreApiError = { error: { code, message } }
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  })
}

export type RoleGuard = (
  request: Request,
  path: string
) => Response | null | Promise<Response | null>

/**
 * The check run before a route. Null lets the request through; otherwise the response to send:
 * 401 with no valid assertion, 403 when the assertion lacks the permission the route needs. The
 * web app's role cookie is read first; without a valid one, the gate's web session stands in
 * as the owner when `webSessionKey` is given. A valid role cookie decides alone.
 */
export function createRoleGuard(
  publicKey: KeyObject,
  now: () => Date = () => new Date(),
  webSessionKey?: WebSessionKey
): RoleGuard {
  const decide = (
    assertion: RoleAssertion | null,
    needed: readonly string[]
  ): Response | null => {
    if (assertion === null) {
      return refusal(401, "unauthenticated", "sign in again")
    }
    if (!needed.some((p) => assertion.permissions.includes(p))) {
      return refusal(403, "forbidden", "you do not have access to this action")
    }
    return null
  }
  return (request, path) => {
    const needed = permissionsFor(request.method, path)
    if (needed === null) return null
    const token = readCookie(request.headers.get("cookie"), ROLE_COOKIE)
    const assertion =
      token === null
        ? null
        : verifyRoleAssertion(token, publicKey, now().getTime() / 1000)
    if (assertion !== null || webSessionKey === undefined) {
      return decide(assertion, needed)
    }
    return webSessionOwner(request, webSessionKey, now).then((owner) =>
      decide(owner, needed)
    )
  }
}

/** Who is calling, for routes whose answer depends on the role (the Ask panel's settings tools). */
export type CallerRole = (
  request: Request
) => RoleAssertion["role"] | Promise<RoleAssertion["role"]>

/**
 * The caller's role from its assertion, or from the gate's web session. The guard has already
 * refused a state-changing request without a valid one, so a missing or lapsed assertion here
 * reads as the assistant, the role with less: it fails closed.
 */
export function createCallerRole(
  publicKey: KeyObject,
  now: () => Date = () => new Date(),
  webSessionKey?: WebSessionKey
): CallerRole {
  return (request) => {
    const token = readCookie(request.headers.get("cookie"), ROLE_COOKIE)
    const assertion =
      token === null
        ? null
        : verifyRoleAssertion(token, publicKey, now().getTime() / 1000)
    if (assertion !== null || webSessionKey === undefined) {
      return assertion?.role ?? "assistant"
    }
    return webSessionOwner(request, webSessionKey, now).then(
      (owner) => owner?.role ?? "assistant"
    )
  }
}
