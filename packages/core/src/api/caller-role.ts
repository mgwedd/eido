import { createPublicKey, verify } from "node:crypto"
import type { KeyObject } from "node:crypto"
import {
  GateRequestError,
  WEB_SESSION_COOKIE,
  verifyWebSession,
} from "@eido/gate"
import type { CoreApiError } from "@eido/schemas"

// Core's API has no sign-in of its own, and the browser reaches it straight through `tailscale
// serve`, past Next. So every request but the health check carries proof of who is calling, one of
// two, both signed elsewhere and only checked here (ADR 0010):
//
// - The web app (which holds the Auth0 session) signs a short-lived role assertion and the browser
//   carries it to core as a cookie. Configured with EIDO_CORE_ROLE_PUBLIC_KEY.
// - The gate signs `eido_web_session` (#678) when the owner signs in with a passkey, in the browser
//   or the native app, and it names the owner. Core checks it against the gate's public key
//   (fetched over the data-plane socket, never configured by hand) and then asks the gate whether
//   the session still runs, so a device that was removed or signed out loses core too (#1330).
//
// A change, and each read ROUTE_PERMISSIONS names, also needs the permission its row lists.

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
  // Which AIs outside eido can be asked is shown beside the rules that open something to them, and
  // both are the owner's.
  {
    methods: ["GET"],
    path: /^\/ask\/readers$/,
    anyOf: ["approval:decide"],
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
  // Who wrote to the owner and what about, for the one who may clear it.
  {
    methods: ["GET"],
    path: /^\/catch-up(\/groups\/[^/]+)?$/,
    anyOf: ["draft:create"],
  },
  // Clearing the inbox: a read asks the mailboxes again, a change is core's own data, and what is
  // proposed waits for the owner's passkey.
  {
    methods: ["PUT"],
    path: /^\/catch-up$/,
    anyOf: ["draft:create"],
  },
  {
    methods: ["POST"],
    path: /^\/catch-up\/(read|clear)$/,
    anyOf: ["draft:create"],
  },
  {
    // A mark dismisses the sender's open owed replies.
    methods: ["PUT"],
    path: /^\/mail\/senders$/,
    anyOf: ["obligation:resolve"],
  },
  {
    // Sorting a conversation dismisses its open owed reply, and undoing it brings the reply back.
    methods: ["POST"],
    path: /^\/texts\/clear$/,
    anyOf: ["obligation:resolve"],
  },
  // A read of what people wrote to the owner, for the ones who may sort it.
  {
    methods: ["GET"],
    path: /^\/texts\/waiting$/,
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
  // The routines are the owner's: what each found, a try over their own material, and a sentence
  // turned into one (ADR 0028). None of them saves or changes a routine.
  { methods: ["GET"], path: /^\/routines$/, anyOf: ["approval:decide"] },
  {
    methods: ["POST"],
    path: /^\/routines\/(try|draft)$/,
    anyOf: ["approval:decide"],
  },
  // Memories are what the owner said about themselves, and they shape every answer (ADR 0027).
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
  // Only proposes; the owner still approves it at the gate.
  {
    methods: ["POST"],
    path: /^\/password-notice\/tidy$/,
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
 * changes nothing and no row guards it: any signed-in caller may read that. A state-changing
 * request no row names gets an empty list: nobody holds it, so a route added without a row here is
 * refused rather than open.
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

/**
 * Nobody gets in on a session unless it `runs`. `unknown`: the gate did not say, and may in a
 * moment. `outdated`: the gate that answers has no such question, so it is older than core.
 */
export type SessionState = "runs" | "ended" | "unknown" | "outdated"
export type SessionCheck = (token: string) => Promise<SessionState>

/** How long the gate's word on a session stands before core asks again. */
export const SESSION_CHECK_MS = 3_000

/**
 * Asks the gate whether a session still runs, at most once in SESSION_CHECK_MS for each session.
 * Requests that arrive together share one question. An answer that did not come is not kept.
 * `onOutdated` hears once that the gate is older than core, and again only after it was not.
 */
export function createSessionCheck(
  ask: (token: string) => Promise<boolean>,
  now: () => number = () => performance.now(),
  onOutdated: () => void = () => undefined
): SessionCheck {
  let told = false
  const known = new Map<
    string,
    { asked: number; state: Promise<SessionState> }
  >()
  return (token) => {
    const at = now()
    for (const [key, { asked }] of known)
      if (at - asked >= SESSION_CHECK_MS) known.delete(key)
    const held = known.get(token)
    if (held !== undefined) return held.state
    const state = ask(token).then(
      (live): SessionState => {
        told = false
        return live ? "runs" : "ended"
      },
      (error: unknown): SessionState => {
        if (error instanceof GateRequestError && error.status === 404) {
          if (!told) onOutdated()
          told = true
          return "outdated"
        }
        known.delete(token)
        return "unknown"
      }
    )
    known.set(token, { asked: at, state })
    return state
  }
}

/** The gate's sessions as core sees them: the key that signed them, and whether one still runs. */
export type GateSessions = { key: WebSessionKey; check: SessionCheck }

// A gate that does not answer is asked again, and nothing is let in or out meanwhile. The Keychain
// can hold a gate up for ten seconds, and each question to it then takes its two seconds to fail. A
// gate that is not running refuses each at once.

/** How often a new request asks: more than ten seconds of a held-up gate, and one of a stopped one. */
const FIRST_ASKS = 6
/** How long an answer that is already made waits, which is time enough for the gate to restart. */
export const GATE_WAIT_MS = 15_000
const ASK_AGAIN_MS = 250

/** Asks until the gate says something other than undefined, or `enough` says to stop. */
async function gateWord<T>(
  ask: () => Promise<T | undefined>,
  enough: (asks: number) => boolean
): Promise<T | undefined> {
  for (let asks = 1; ; asks++) {
    const word = await ask()
    if (word !== undefined || enough(asks)) return word
    await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS))
  }
}
const askedEnough = (asks: number): boolean => asks >= FIRST_ASKS

function refusal(
  status: 401 | 403 | 503,
  code: "unauthenticated" | "forbidden" | "gate_unavailable",
  message: string
): Response {
  const body: CoreApiError = { error: { code, message } }
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  })
}

const signInAgain = () => refusal(401, "unauthenticated", "sign in again")
const gateSilent = () =>
  refusal(
    503,
    "gate_unavailable",
    "the gate is not answering, so your sign-in cannot be checked; try again in a moment"
  )

/** What the owner reads when core runs beside a gate that is older than it. */
export const HALF_UPDATED =
  "eido is half updated: its gate is older than the rest, so no sign-in can be checked; run pnpm stack:update on the Mac"
const halfUpdated = () => refusal(503, "gate_unavailable", HALF_UPDATED)

/** Why a gate session does not let its request in, or null when it does. */
async function sessionRefusal(
  token: string,
  sessions: GateSessions,
  enough: (asks: number) => boolean
): Promise<Response | null> {
  const refused = await gateWord(async () => {
    switch (await sessions.check(token)) {
      case "runs":
        return null
      case "ended":
        return signInAgain()
      case "outdated":
        return halfUpdated()
      case "unknown":
        return undefined
    }
  }, enough)
  return refused === undefined ? gateSilent() : refused
}

/** Who is calling, once they are let in. */
export type Caller = {
  /** For routes whose answer depends on it (the Ask panel's settings tools). */
  readonly role: RoleAssertion["role"]
  /**
   * The response to send instead of an answer when the session the request came in on has ended
   * since, or null. Cheap: the gate is asked at most once in SESSION_CHECK_MS. While the gate does
   * not answer this waits, up to GATE_WAIT_MS, so what is held back meanwhile is not lost.
   */
  readonly ended: () => Promise<Response | null>
}

/** The check run before a route: who is calling, or the response that refuses them. */
export type Admission = (
  request: Request,
  path: string
) => Promise<Caller | Response>

/**
 * 401 with no valid role assertion and no running gate session, 503 when the gate could not be asked
 * about one, 403 when the caller lacks the permission the route needs. The web app's role cookie is
 * read first and a valid one decides alone; without one, the gate's session stands in as the owner.
 * With neither a key nor sessions configured nobody is let in.
 */
export function createAdmission({
  rolePublicKey: publicKey,
  sessions,
  now = () => new Date(),
}: {
  rolePublicKey?: KeyObject | undefined
  sessions?: GateSessions | undefined
  now?: () => Date
}): Admission {
  const allowed = (
    permissions: ReadonlySet<string>,
    needed: readonly string[] | null,
    caller: Caller
  ): Caller | Response =>
    needed === null || needed.some((p) => permissions.has(p))
      ? caller
      : refusal(403, "forbidden", "you do not have access to this action")

  return async (request, path) => {
    const needed = permissionsFor(request.method, path)
    const cookies = request.headers.get("cookie")
    const role = readCookie(cookies, ROLE_COOKIE)
    const assertion =
      role === null || publicKey === undefined
        ? null
        : verifyRoleAssertion(role, publicKey, now().getTime() / 1000)
    if (assertion !== null)
      return allowed(new Set(assertion.permissions), needed, {
        role: assertion.role,
        ended: () => Promise.resolve(null),
      })

    const token = readCookie(cookies, WEB_SESSION_COOKIE)
    if (token === null || sessions === undefined) return signInAgain()
    const key = await gateWord(
      async () => (await sessions.key()) ?? undefined,
      askedEnough
    )
    if (key === undefined) return gateSilent()
    if (!signedByGate(token, key, now)) return signInAgain()
    const ended = () => {
      const until = performance.now() + GATE_WAIT_MS
      return sessionRefusal(token, sessions, () => performance.now() >= until)
    }
    return (
      (await sessionRefusal(token, sessions, askedEnough)) ??
      allowed(OWNER_PERMISSIONS, needed, { role: "owner", ended })
    )
  }
}

/** Whether the gate signed this session and it has not reached its end. */
function signedByGate(token: string, key: string, now: () => Date): boolean {
  try {
    return verifyWebSession(token, key, now).ok
  } catch {
    return false
  }
}
