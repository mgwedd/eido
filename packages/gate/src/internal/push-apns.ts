import {
  createPrivateKey,
  randomUUID,
  sign as signBytes,
  type KeyObject,
} from "node:crypto"
import { connect as http2Connect } from "node:http2"
import type { ClientHttp2Session } from "node:http2"
import { APNS_HOSTS } from "@eido/schemas"
import type { ApnsEnvironment } from "@eido/schemas"

/**
 * The APNs sender (#1176): the native app's counterpart of the Web Push sender. Only the gate
 * runs it. The provider key (the `.p8` file Apple issues) is read through `key()` only to sign a
 * short-lived provider token, and neither the key nor the token is returned, logged or put in an
 * error. The one outbound host is the one `APNS_HOSTS` names for the configured environment.
 */

/** Where the vault holds the `.p8` provider key: `pnpm stack:gate connect apns` writes it, only the sender reads it. */
export const APNS_KEY = {
  connector: "eido-apns",
  kind: "api_key",
  client: "write",
} as const

/** What a push says, and nothing else: the app opens and asks the gate what is waiting. */
export type ApnsCategory =
  | "approval_waiting"
  | "recovery_started"
  | "execution_not_run"
  | "connector_stopped"
  | "routine_result"
  | "routine_not_run"
  | "many_changes"

/**
 * The only wire payload. `aps` carries a localisation key the app resolves to its own text, so
 * the alert shows no content; `v`, `category` and `id` are the only other keys. `id` is the
 * waiting approval's opaque id for `approval_waiting` (#1199), so a tap opens that approval, the
 * run's for `many_changes`, and a fresh id for the other events. Callers cannot pass an intent, a count or any text.
 */
export function apnsPayload(category: ApnsCategory, id: string): string {
  if (id.length === 0 || id.length > 64) throw new Error("invalid event id")
  return JSON.stringify({
    aps: {
      alert: { "loc-key": category },
      category,
      "mutable-content": 1,
    },
    v: 1,
    category,
    id,
  })
}

/** How one APNs request ended: its HTTP status and the `reason` it gave, when it answered. */
export type ApnsResponse = { status: number; reason?: string }

export type ApnsSenderOptions = {
  /** The `.p8` key in PEM form, or undefined when the vault holds none. */
  key: () => Promise<string | undefined>
  teamId: string
  keyId: string
  /** The app's bundle id, sent as `apns-topic`. */
  topic: string
  environment: ApnsEnvironment
  /** Opens the HTTP/2 connection to `https://<host>`; tests pass a cleartext one. */
  connect?: (authority: string) => ClientHttp2Session
  now?: () => number
  /** How long one request may take before it counts as failed. */
  timeoutMs?: number
}

/** APNs asks for a new provider token no more often than every 20 minutes, and at least hourly. */
const TOKEN_LIFETIME_MS = 30 * 60_000
const REQUEST_TIMEOUT_MS = 10_000

/**
 * How one send came out: no usable provider key (`unavailable`), an answer from APNs, or no
 * answer at all (a connection error or timeout, `failed`).
 */
export type ApnsSend =
  | { kind: "unavailable" }
  | { kind: "answered"; response: ApnsResponse }
  | { kind: "failed" }

export type ApnsSender = {
  /**
   * Sends one payload to one device token. Never throws. APNs keeps, and the phone shows, only
   * the newest push with the same `collapseId`.
   */
  send: (
    token: string,
    payload: string,
    expiresAt: number,
    collapseId: ApnsCategory
  ) => Promise<ApnsSend>
  close: () => void
}

function base64url(bytes: Buffer | string): string {
  return Buffer.from(bytes).toString("base64url")
}

function parseKey(pem: string): KeyObject | undefined {
  try {
    const key = createPrivateKey(pem)
    const curve = key.asymmetricKeyDetails?.namedCurve
    return key.asymmetricKeyType === "ec" &&
      (curve === "prime256v1" || curve === "P-256")
      ? key
      : undefined
  } catch {
    return undefined
  }
}

/** True when `pem` is an EC P-256 private key, the only kind APNs token auth accepts. */
export function isApnsKey(pem: string): boolean {
  return parseKey(pem) !== undefined
}

/**
 * The ES256 provider token: header `{alg, kid}`, claims `{iss, iat}`, signed as raw r||s.
 * Exported for the test that verifies it against the public key.
 */
export function providerToken(
  key: KeyObject,
  teamId: string,
  keyId: string,
  issuedAtSeconds: number
): string {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: keyId }))
  const claims = base64url(
    JSON.stringify({ iss: teamId, iat: issuedAtSeconds })
  )
  const signature = signBytes("sha256", Buffer.from(`${header}.${claims}`), {
    key,
    dsaEncoding: "ieee-p1363",
  })
  return `${header}.${claims}.${base64url(signature)}`
}

export function createApnsSender(options: ApnsSenderOptions): ApnsSender {
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  const authority = `https://${APNS_HOSTS[options.environment]}`
  const open = options.connect ?? ((target) => http2Connect(target))
  let session: ClientHttp2Session | undefined
  let cached: { token: string; issuedAt: number } | undefined

  async function bearer(): Promise<string | undefined> {
    const current = now()
    if (cached !== undefined && current - cached.issuedAt < TOKEN_LIFETIME_MS)
      return cached.token
    const pem = await options.key()
    if (pem === undefined) return undefined
    const key = parseKey(pem)
    if (key === undefined) return undefined
    const token = providerToken(
      key,
      options.teamId,
      options.keyId,
      Math.floor(current / 1000)
    )
    cached = { token, issuedAt: current }
    return token
  }

  function connection(): ClientHttp2Session {
    if (session !== undefined && !session.closed && !session.destroyed)
      return session
    const fresh = open(authority)
    // A session error surfaces on each request's stream; this keeps it from escaping as an
    // unhandled 'error' event and drops the dead session so the next send reconnects.
    fresh.on("error", () => {
      if (session === fresh) session = undefined
    })
    fresh.on("close", () => {
      if (session === fresh) session = undefined
    })
    session = fresh
    return fresh
  }

  function request(
    authorization: string,
    token: string,
    payload: string,
    expiresAt: number,
    collapseId: ApnsCategory
  ): Promise<ApnsResponse> {
    return new Promise((resolve, reject) => {
      const stream = connection().request({
        ":method": "POST",
        ":path": `/3/device/${token}`,
        authorization: `bearer ${authorization}`,
        "apns-topic": options.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(expiresAt),
        "apns-collapse-id": collapseId,
        "apns-id": randomUUID(),
        "content-type": "application/json",
      })
      let status = 0
      const chunks: Buffer[] = []
      stream.setTimeout(timeoutMs, () => {
        stream.close()
        reject(new Error("apns timeout"))
      })
      stream.on("response", (headers) => {
        status = Number(headers[":status"])
      })
      stream.on("data", (chunk: Buffer) => chunks.push(chunk))
      stream.on("error", reject)
      stream.on("end", () => {
        if (!Number.isInteger(status) || status === 0) {
          reject(new Error("apns no status"))
          return
        }
        resolve({ status, reason: reasonOf(Buffer.concat(chunks)) })
      })
      stream.end(payload)
    })
  }

  return {
    async send(token, payload, expiresAt, collapseId) {
      try {
        const authorization = await bearer()
        if (authorization === undefined) return { kind: "unavailable" }
        const response = await request(
          authorization,
          token,
          payload,
          expiresAt,
          collapseId
        )
        // An expired provider token is minted again on the next send, never retried here.
        if (
          response.status === 403 &&
          response.reason === "ExpiredProviderToken"
        )
          cached = undefined
        return { kind: "answered", response }
      } catch {
        return { kind: "failed" }
      }
    },
    close() {
      session?.destroy()
      session = undefined
    },
  }
}

/** The `reason` string of an APNs error body, or undefined for an empty or unreadable one. */
function reasonOf(body: Buffer): string | undefined {
  if (body.length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"))
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "reason" in parsed &&
      typeof parsed.reason === "string" &&
      /^[A-Za-z]{1,64}$/.test(parsed.reason)
    )
      return parsed.reason
    return undefined
  } catch {
    return undefined
  }
}
