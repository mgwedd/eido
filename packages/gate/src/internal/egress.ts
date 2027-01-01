import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { validateConnectorManifest } from "@eido/schemas"
import type { ConnectorManifest, ConnectorOperation } from "@eido/schemas"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import {
  disableOutdatedPin,
  egressAllowlist,
  getPinnedManifest,
} from "./connectors"
import { ControlStateError } from "./control-checkpoint"
import { connectorRevocationDeps, refreshGoogleToken } from "./oauth-refresh"
import type {
  ConnectorProbe,
  ProbeOutcome,
  ReviewedManifestReader,
} from "./connector-connect"
import { authorizedCall } from "./vault/authorized-call"
import {
  ConnectorDisabledError,
  GrantRevokedError,
  UpstreamError,
  markGrantRevoked,
} from "./vault/revocation"
import type { Vault } from "./vault/vault"
import { returnDailyRequest, takeDailyRequest } from "./connector-quota"
import type { Seen } from "./health/seen"
import { isRateLimited, parseRetryAfter } from "./google-rest"
import {
  beginConnectorRead,
  recordConnectorAccountEmail,
  recordConnectorReadFailure,
  recordConnectorReadSuccess,
  releaseConnectorProbe,
} from "./connector-health"
import type { ReadAttempt, ReadFailureCode } from "./connector-health"

type ReadOptions = {
  db: DatabaseSync
  vault: Vault
  /** OAuth client id of each read connector's client, for the refresh-token exchange. */
  clientIds?: Readonly<Record<string, string>>
  fetch?: typeof fetch
  now?: () => number
  /** Keeps whether Google ends each sign-in by itself. */
  seen?: Pick<Seen, "googleEnds"> | undefined
}

type Options = ReadOptions & {
  port?: number
  maxBodyBytes?: number
  timeoutMs?: number
  random?: () => number
  /** The reviewed manifest a pin is compared with when a basic-url read is refused for its route. */
  reviewedManifest?: ReviewedManifestReader
}

type Route = NonNullable<ConnectorOperation["routes"]>[number]
// Plain fields, not parameter properties: the gate runs under Node's type stripping.
class Refusal extends Error {
  readonly status: number
  readonly reason: string
  constructor(status: number, reason: string) {
    super(reason)
    this.status = status
    this.reason = reason
  }
}
const fail = (status: number, reason: string): never => {
  throw new Refusal(status, reason)
}
/**
 * The largest answer to one Gmail message read. `format=raw` returns the message with its attachments
 * as base64url, so the 50 MB Gmail accepts for one message comes back a third larger.
 */
const GMAIL_MESSAGE_BYTES = 72 * 1024 * 1024
const GMAIL_MESSAGE_PATH = "/gmail/v1/users/me/messages/{id}"

/** The response limit for `route`: `limit`, except for a Gmail message read. */
const responseLimit = (route: Route, method: string, limit: number): number =>
  method === "GET" &&
  route.host === GMAIL_PROFILE_HOST &&
  route.pathPattern === GMAIL_MESSAGE_PATH
    ? Math.max(limit, GMAIL_MESSAGE_BYTES)
    : limit

const within = (path: string, prefix: string) =>
  path === prefix ||
  path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)
const matches = (path: string, pattern: string) => {
  const actual = path.split("/")
  const template = pattern.split("/")
  return (
    actual.length === template.length &&
    template.every((part, i) =>
      /^\{[A-Za-z][A-Za-z0-9_]*\}$/.test(part)
        ? actual[i] !== ""
        : actual[i] === part
    )
  )
}

function targetURL(raw: string): URL {
  // Check the raw path before WHATWG URL normalizes dot segments away. Repeated encoding,
  // backslashes and escaped delimiters are rejected rather than delegated to upstream routers.
  if (!/^https:\/\//.test(raw) || /[\\\s]/.test(raw))
    return fail(400, "invalid_target")
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return fail(400, "invalid_target")
  }
  if (url.username || url.password || url.port || url.hash)
    return fail(400, "invalid_target")
  const rawPath = /^https:\/\/[^/?#]+([^?#]*)/.exec(raw)?.[1] ?? ""
  if (/%(?:2f|5c|25)/i.test(rawPath)) return fail(400, "invalid_path")
  let path: string
  try {
    path = decodeURIComponent(rawPath)
  } catch {
    return fail(400, "invalid_path")
  }
  if (
    path.split("/").some((part) => part === "." || part === "..") ||
    path.includes("//")
  )
    return fail(400, "invalid_path")
  url.pathname = path || "/"
  return url
}

async function bytes(
  stream: AsyncIterable<Uint8Array>,
  limit: number
): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    if (size > limit) return fail(502, "body_limit")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function* responseChunks(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal
): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader()
  const abort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener("abort", abort, { once: true })
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) return
      yield next.value
    }
  } finally {
    signal.removeEventListener("abort", abort)
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

const STRIP = new Set([
  "authorization",
  "cookie",
  "host",
  "connection",
  "proxy-authorization",
  "proxy-authenticate",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "x-eido-connector",
  "x-eido-target",
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
])

function selectedRoute(
  db: DatabaseSync,
  connector: string,
  target: URL,
  method: string,
  healthAttempt: ReadAttempt | boolean = false
): Route {
  try {
    return selectedRouteVerified(db, connector, target, method, healthAttempt)
  } catch (error) {
    // The pinned manifests are authority: while they do not match the protected checkpoint,
    // nothing is routed.
    if (error instanceof ControlStateError)
      return fail(503, "control_state_unverified")
    throw error
  }
}

function selectedRouteVerified(
  db: DatabaseSync,
  connector: string,
  target: URL,
  method: string,
  healthAttempt: ReadAttempt | boolean
): Route {
  const state = db
    .prepare(
      "SELECT enabled, health, probe_started_at, probe_lease_id FROM connectors WHERE name = ?"
    )
    .get(connector)
  if (!state) return fail(404, "connector_unknown")
  if (state["enabled"] !== 1) return fail(423, "connector_disabled")
  if (
    state["health"] === "open" &&
    (healthAttempt === false ||
      (healthAttempt !== true &&
        (!healthAttempt.probe ||
          typeof state["probe_started_at"] !== "string" ||
          state["probe_lease_id"] !== healthAttempt.probeLeaseId)))
  )
    return fail(503, "connector_open")
  if (!egressAllowlist(db).some((entry) => entry.host === target.hostname))
    return fail(403, "global_host_denied")
  const manifest = getPinnedManifest(db, connector)
  const host = manifest?.egress.hosts.find(
    (entry) => entry.host === target.hostname
  )
  if (!host) return fail(403, "connector_host_denied")
  if (
    !host.methods.some((allowed) => allowed === method) ||
    !host.pathPrefixes.some((prefix) => within(target.pathname, prefix))
  )
    return fail(405, "connector_route_denied")
  const found = (manifest?.operations ?? []).flatMap((operation) =>
    (operation.routes ?? [])
      .filter(
        (route) =>
          route.host === target.hostname &&
          route.method === method &&
          matches(target.pathname, route.pathPattern)
      )
      .map((route) => ({ operation, route }))
  )
  if (!found.length) return fail(406, "operation_route_denied")
  // A broad read route must never shadow a write route, even when pinned together.
  if (found.some(({ operation }) => operation.effect !== "read"))
    return fail(409, "write_operation_denied")
  const match = found[0]
  if (!match) return fail(406, "operation_route_denied")
  return match.route
}

/** The refusals that say the pin does not cover the host, method or path a read asked for. */
const ROUTE_REFUSALS: ReadonlySet<string> = new Set([
  "global_host_denied",
  "connector_host_denied",
  "connector_route_denied",
  "operation_route_denied",
])

/** Whether `manifest` declares a read of `target`. */
function readsTarget(manifest: ConnectorManifest, target: URL, method: string) {
  return manifest.operations.some(
    (operation) =>
      operation.effect === "read" &&
      (operation.routes ?? []).some(
        (route) =>
          route.host === target.hostname &&
          route.method === method &&
          matches(target.pathname, route.pathPattern)
      )
  )
}

/**
 * A basic-url read (SimpleFIN) refused for its host or route, when the reviewed manifest is newer
 * than the pin and does cover it: the pin is behind the code, every read is refused the same way,
 * and no health is recorded for a refusal. Turn the connector off as outdated, which offers the
 * owner the signed re-pin. A read neither manifest covers changes nothing.
 */
function disableIfPinIsBehind(
  options: Options,
  connector: string,
  target: URL,
  method: string
): void {
  const { db } = options
  if (getPinnedManifest(db, connector)?.auth.type !== "basic-url") return
  const reviewed = options.reviewedManifest?.(connector)
  const checked = validateConnectorManifest(reviewed)
  if (checked.ok && readsTarget(checked.value, target, method))
    disableOutdatedPin(db, connector, reviewed)
}

/** Build the destination from the pinned host/template, with escaped request components. */
function upstreamURL(route: Route, target: URL): string {
  const segments = target.pathname.split("/")
  const path = route.pathPattern
    .split("/")
    .map((part, index) =>
      /^\{[A-Za-z][A-Za-z0-9_]*\}$/.test(part)
        ? encodeURIComponent(decodeURIComponent(segments[index] ?? ""))
        : part
    )
    .join("/")
  const query = [...target.searchParams]
    .map(
      ([key, value]) =>
        `${encodeURIComponent(key)}=${encodeURIComponent(value)}`
    )
    .join("&")
  return `https://${route.host}${path}${query ? `?${query}` : ""}`
}

type ReadInit = {
  method: string
  headers: Headers
  body?: Uint8Array<ArrayBuffer>
  signal: AbortSignal
  /** Runs before each upstream attempt; it throws to stop the call. */
  beforeCall: () => void
}

/**
 * The read client's credential for an `auth: basic-url` connector (SimpleFIN, #51): an access URL
 * (https, with a user and password before the host) held in the vault as the read client's api_key. It answers the
 * Authorization header for `upstream` when the access URL names the same host and `upstream`
 * lies under its path, and the strings the response must not echo. The URL itself never leaves
 * the gate.
 */
function basicUrlCredential(
  accessUrl: string,
  upstream: URL
): { authorization: string; secrets: string[] } {
  let parsed: URL
  let user: string
  let password: string
  try {
    parsed = new URL(accessUrl)
    user = decodeURIComponent(parsed.username)
    password = decodeURIComponent(parsed.password)
  } catch {
    return fail(424, "credential_invalid")
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username === "" ||
    parsed.password === "" ||
    parsed.hostname !== upstream.hostname ||
    parsed.port !== "" ||
    !within(upstream.pathname, parsed.pathname.replace(/\/$/, "") || "/")
  )
    return fail(424, "credential_invalid")
  const authorization = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`
  return {
    authorization,
    secrets: [accessUrl, parsed.password, password, authorization],
  }
}

const NEVER_CONNECTED: ReadonlySet<unknown> = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ETIMEDOUT",
])
const CONNECTING: ReadonlySet<unknown> = new Set(["getaddrinfo", "connect"])

/** Node's fetch gave up opening the connection, TLS included; the request is sent only after that. */
const CONNECT_TIMEOUT = "UND_ERR_CONNECT_TIMEOUT"

/**
 * Whether a failed fetch never opened a connection, so the upstream cannot have counted a request:
 * the name did not resolve, or every address refused, was unreachable or let the connection time
 * out. A timeout once connected or a reset is not one: the request may have arrived.
 */
export function neverConnected(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined
  const failures: readonly unknown[] =
    cause instanceof AggregateError ? cause.errors : [cause]
  return (
    failures.length > 0 &&
    failures.every(
      (failure) =>
        failure instanceof Error &&
        "code" in failure &&
        (failure.code === CONNECT_TIMEOUT ||
          (NEVER_CONNECTED.has(failure.code) &&
            "syscall" in failure &&
            CONNECTING.has(failure.syscall)))
    )
  )
}

/**
 * One request counted against the connector's daily budget. One that never connected is given back,
 * so hours offline do not spend it.
 */
async function countedFetch(
  options: ReadOptions,
  connector: string,
  url: string,
  init: RequestInit
): Promise<Response> {
  const takenAt = (options.now ?? Date.now)()
  if (!takeDailyRequest(options.db, connector, takenAt))
    fail(429, "daily_limit")
  try {
    return await (options.fetch ?? fetch)(url, init)
  } catch (error) {
    if (neverConnected(error))
      returnDailyRequest(options.db, connector, takenAt)
    throw error
  }
}

/**
 * One upstream read for an `auth: basic-url` connector. There is no refresh: a 401 or 403 disables
 * the connector once with `auth_failed`, audited, and the read is not retried.
 */
async function basicUrlRead(
  options: ReadOptions,
  connector: string,
  url: string,
  init: ReadInit
): Promise<{ upstream: Response; tokens: readonly string[] }> {
  const accessUrl = await options.vault.get({
    connector,
    kind: "api_key",
    client: "read",
  })
  if (accessUrl === undefined) return fail(424, "credential_missing")
  const { authorization, secrets } = basicUrlCredential(accessUrl, new URL(url))
  init.beforeCall()
  const headers = new Headers(init.headers)
  headers.set("authorization", authorization)
  const upstream = await countedFetch(options, connector, url, {
    method: init.method,
    headers,
    ...(init.body === undefined ? {} : { body: init.body }),
    redirect: "manual",
    signal: init.signal,
  })
  if (upstream.status === 401 || upstream.status === 403) {
    void upstream.body?.cancel().catch(() => undefined)
    await markGrantRevoked(
      connector,
      "read",
      "unauthorized",
      connectorRevocationDeps(options.db, options.vault, "system")
    )
    throw new GrantRevokedError(connector)
  }
  return { upstream, tokens: secrets }
}

/** The read path for a connector's pinned auth type. */
function readFor(
  options: ReadOptions,
  connector: string
): typeof authorizedRead {
  return getPinnedManifest(options.db, connector)?.auth.type === "basic-url"
    ? basicUrlRead
    : authorizedRead
}

/**
 * One upstream read with the connector's read-client credential. A missing or refused access
 * token is refreshed once from the stored refresh token and the read retried once. A grant the
 * token endpoint revokes (`invalid_grant`), or an access token refused with no way to refresh it,
 * disables the connector with `auth_failed` and audits it with a hash of the error class.
 */
async function authorizedRead(
  options: ReadOptions,
  connector: string,
  url: string,
  init: ReadInit
): Promise<{ upstream: Response; tokens: readonly string[] }> {
  const deps = connectorRevocationDeps(options.db, options.vault, "system")
  const tokens: string[] = []
  let refused = false
  const revoke = async (): Promise<never> => {
    await markGrantRevoked(connector, "read", "unauthorized", deps)
    throw new GrantRevokedError(connector)
  }
  let upstream: Response
  try {
    upstream = await authorizedCall({
      connector,
      client: "read",
      ...deps,
      refresh: (refreshToken) =>
        refreshGoogleToken(
          {
            vault: options.vault,
            connector,
            client: "read",
            clientId: options.clientIds?.[connector],
            signal: init.signal,
            seen: options.seen,
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          },
          refreshToken
        ),
      call: async (accessToken) => {
        init.beforeCall()
        tokens.push(accessToken)
        const headers = new Headers(init.headers)
        headers.set("authorization", `Bearer ${accessToken}`)
        const response = await countedFetch(options, connector, url, {
          method: init.method,
          headers,
          ...(init.body === undefined ? {} : { body: init.body }),
          redirect: "manual",
          signal: init.signal,
        })
        if (response.status === 401) {
          refused = true
          void response.body?.cancel().catch(() => undefined)
        }
        return response
      },
    })
  } catch (error) {
    if (
      refused &&
      error instanceof UpstreamError &&
      error.errorClass === "no_refresh_token"
    )
      return revoke()
    throw error
  }
  if (upstream.status === 401) return revoke()
  return { upstream, tokens }
}

/**
 * The refusal a failed read answers with; anything unexpected reveals nothing. A disabled
 * connector never gets here: admission refuses it before the read starts.
 */
function refusalFor(error: unknown): unknown {
  if (error instanceof GrantRevokedError)
    return new Refusal(502, "grant_revoked")
  if (error instanceof UpstreamError)
    return error.errorClass === "no_refresh_token"
      ? new Refusal(424, "credential_missing")
      : new Refusal(502, "token_refresh_failed")
  return error
}

const GMAIL_PROFILE_HOST = "gmail.googleapis.com"
const GMAIL_PROFILE_PATH = "/gmail/v1/users/me/profile"

function recordProfileEmail(
  db: DatabaseSync,
  connector: string,
  route: Route,
  text: string
): void {
  if (
    route.host !== GMAIL_PROFILE_HOST ||
    route.pathPattern !== GMAIL_PROFILE_PATH
  )
    return
  try {
    const parsed: unknown = JSON.parse(text)
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "emailAddress" in parsed &&
      typeof parsed.emailAddress === "string"
    )
      recordConnectorAccountEmail(db, connector, parsed.emailAddress)
  } catch {
    // An unreadable body is not a profile; leave the stored email unchanged.
  }
}

/**
 * A read connector's health probe for `POST /connectors/{name}/connected` (#98): one pinned read
 * through the same route checks and credential path as the proxy, refreshing the access token
 * when it has expired. It records no health itself; the connected route does.
 */
export function egressProbe(
  options: ReadOptions & { timeoutMs?: number },
  connector: string,
  probeUrl: string
): ConnectorProbe {
  return async (): Promise<ProbeOutcome> => {
    const signal = AbortSignal.timeout(options.timeoutMs ?? 30_000)
    try {
      const target = targetURL(probeUrl)
      const check = () =>
        selectedRoute(options.db, connector, target, "GET", true)
      const route = check()
      const { upstream } = await readFor(options, connector)(
        options,
        connector,
        upstreamURL(route, target),
        {
          method: "GET",
          headers: new Headers(),
          signal,
          beforeCall: () => void check(),
        }
      )
      if (
        upstream.ok &&
        route.host === GMAIL_PROFILE_HOST &&
        route.pathPattern === GMAIL_PROFILE_PATH
      )
        recordProfileEmail(
          options.db,
          connector,
          route,
          await upstream.text().catch(() => "")
        )
      else void upstream.body?.cancel().catch(() => undefined)
      if (upstream.status === 402) return "payment_required"
      return upstream.ok ? "ok" : "unavailable"
    } catch (error) {
      if (
        error instanceof GrantRevokedError ||
        error instanceof ConnectorDisabledError
      )
        return "auth_failed"
      if (neverConnected(error)) return "unreachable"
      return signal.aborted ? "timeout" : "unavailable"
    }
  }
}

/** The refusals that are a failed read, once the request was on its way. */
const FAILURE_OF: Readonly<Partial<Record<string, ReadFailureCode>>> = {
  upstream_timeout: "timeout",
  upstream_failure: "handshake_failed",
}

/** Internal listener lifecycle. Only the address/request contract is consumed outside the gate. */
export async function startEgressProxy(
  options: Options
): Promise<{ baseUrl: string; port: number; close(): Promise<void> }> {
  const { db } = options
  const limit = options.maxBodyBytes ?? 8 * 1024 * 1024
  const timeout = options.timeoutMs ?? 30_000
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !Number.isSafeInteger(timeout) ||
    timeout < 1
  )
    throw new Error("invalid egress limits")
  const handle = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeout)
    const bounded = <T>(promise: Promise<T>): Promise<T> => {
      if (controller.signal.aborted)
        return Promise.reject(new Refusal(502, "upstream_timeout"))
      return new Promise((resolve, reject) => {
        const abort = () => reject(new Refusal(502, "upstream_timeout"))
        controller.signal.addEventListener("abort", abort, { once: true })
        void promise
          .then(resolve, reject)
          .finally(() => controller.signal.removeEventListener("abort", abort))
      })
    }
    let callerLeft = false
    const disconnect = () => {
      callerLeft = true
      controller.abort()
    }
    res.on("close", disconnect)
    let connector = ""
    let attempt: ReadAttempt | undefined
    let upstreamReadStarted = false
    let probeOutcomeRecorded = false
    let tokens: readonly string[] = []
    let requested: URL | undefined
    const method = req.method ?? "GET"
    const work = async () => {
      const connectorHeader = req.headers["x-eido-connector"]
      connector = typeof connectorHeader === "string" ? connectorHeader : ""
      let summary: Record<string, string | number> = {}
      try {
        if (req.url !== "/" || !/^[a-z][a-z0-9-]{0,63}$/.test(connector))
          fail(400, "invalid_request")
        const targetHeader = req.headers["x-eido-target"]
        if (typeof targetHeader !== "string") fail(400, "invalid_target")
        const target = targetURL(
          typeof targetHeader === "string" ? targetHeader : ""
        )
        requested = target
        const route = selectedRoute(db, connector, target, method, true)
        attempt = beginConnectorRead(
          db,
          connector,
          (options.now ?? Date.now)(),
          method
        )
        const admitted = attempt
        if (!admitted.allowed) fail(503, admitted.reason ?? "connector_open")
        selectedRoute(db, connector, target, method, admitted)
        summary = {
          method,
          host: target.hostname,
          pathTemplate: route.pathPattern,
        }
        const body = await bounded(bytes(req, limit))
        if (method === "GET" && body.length) fail(400, "get_body_denied")
        const headers = new Headers()
        const connection = (req.headers.connection ?? "")
          .toLowerCase()
          .split(",")
          .map((value) => value.trim())
        for (const [name, value] of Object.entries(req.headers)) {
          if (
            !STRIP.has(name) &&
            !connection.includes(name) &&
            typeof value === "string"
          )
            headers.set(name, value)
        }
        const read = await bounded(
          readFor(options, connector)(
            options,
            connector,
            upstreamURL(route, target),
            {
              method,
              headers,
              ...(body.length ? { body: new Uint8Array(body) } : {}),
              signal: controller.signal,
              // Recheck after vault and token-endpoint IO: disabling a connector while awaiting a
              // token stops the call.
              beforeCall: () => {
                selectedRoute(db, connector, target, method, admitted)
                if (controller.signal.aborted) fail(502, "upstream_timeout")
                upstreamReadStarted = true
              },
            }
          )
        )
        tokens = read.tokens
        const upstream = read.upstream
        if (upstream.status >= 300 && upstream.status < 400) {
          void upstream.body?.cancel().catch(() => undefined)
          if (attempt.probe) {
            recordConnectorReadFailure(
              db,
              connector,
              "unavailable",
              attempt,
              (options.now ?? Date.now)(),
              options.random ?? Math.random
            )
            probeOutcomeRecorded = true
          }
          fail(502, "redirect_denied")
        }
        // Bound and inspect before sending headers: neither oversized nor token-echo responses
        // can partially leak. The bounded payload is then released to the caller.
        const responseBody = upstream.body
          ? await bounded(
              bytes(
                responseChunks(upstream.body, controller.signal),
                responseLimit(route, method, limit)
              )
            )
          : Buffer.alloc(0)
        if (
          tokens.some(
            (token) =>
              responseBody.includes(Buffer.from(token)) ||
              [...upstream.headers.values()].some((value) =>
                value.includes(token)
              )
          )
        )
          fail(502, "credential_echo")
        if (controller.signal.aborted) fail(502, "upstream_timeout")
        // A rate limit (429, or Google's 403 with a rate-limit reason) is a failure that waits at
        // least the upstream's Retry-After, not a success that lets the next read hit it again.
        const rateLimited = isRateLimited(upstream.status, responseBody)
        // 402 is SimpleFIN Bridge saying a payment is due: reads fail until it is made, so the
        // connector backs off like an unavailable upstream, with its own code, instead of
        // reporting healthy.
        if (upstream.status >= 500 || upstream.status === 402 || rateLimited) {
          const at = (options.now ?? Date.now)()
          recordConnectorReadFailure(
            db,
            connector,
            rateLimited
              ? "rate_limited"
              : upstream.status === 402
                ? "payment_required"
                : "unavailable",
            attempt,
            at,
            options.random ?? Math.random,
            parseRetryAfter(upstream.headers.get("retry-after"), at)
          )
          probeOutcomeRecorded = true
        } else {
          if (upstream.status >= 200 && upstream.status < 300)
            recordProfileEmail(
              db,
              connector,
              route,
              responseBody.toString("utf8")
            )
          recordConnectorReadSuccess(db, connector, attempt)
          probeOutcomeRecorded = true
        }
        append(db, {
          actor: "system",
          action:
            upstream.status < 400
              ? "egress_allowed"
              : `egress_allowed.failed.${String(upstream.status)}`,
          target: connector,
          detailHash: payloadHash({ ...summary, status: upstream.status }),
        })
        res.writeHead(upstream.status, {
          "content-type":
            upstream.headers.get("content-type") ?? "application/octet-stream",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        })
        res.end(responseBody)
      } catch (caught) {
        const error = refusalFor(caught)
        const refusal = timedOut
          ? new Refusal(502, "upstream_timeout")
          : error instanceof Refusal
            ? error
            : new Refusal(502, "upstream_failure")
        if (attempt !== undefined && !probeOutcomeRecorded) {
          // Core stopping or giving up mid-read says nothing about the service. A read that never
          // connected does, and counts even when it was the token refresh before the read.
          const failure = callerLeft
            ? undefined
            : neverConnected(caught)
              ? "unreachable"
              : upstreamReadStarted
                ? FAILURE_OF[refusal.reason]
                : undefined
          if (failure !== undefined)
            recordConnectorReadFailure(
              db,
              connector,
              failure,
              attempt,
              (options.now ?? Date.now)(),
              options.random ?? Math.random
            )
          else releaseConnectorProbe(db, connector, attempt)
          probeOutcomeRecorded = true
        }
        if (requested !== undefined && ROUTE_REFUSALS.has(refusal.reason))
          disableIfPinIsBehind(options, connector, requested, method)
        append(db, {
          actor: "system",
          action: "egress_refused",
          target: /^[a-z][a-z0-9-]{0,63}$/.test(connector)
            ? connector
            : "unknown",
          detailHash: payloadHash({ ...summary, reason: refusal.reason }),
        })
        if (!res.destroyed) {
          res.writeHead(refusal.status, {
            "content-type": "application/json",
            "cache-control": "no-store",
          })
          res.end(JSON.stringify({ reason: refusal.reason }))
        }
      }
    }
    try {
      await work()
    } finally {
      if (attempt?.probe === true && !probeOutcomeRecorded) {
        releaseConnectorProbe(db, connector, attempt)
      }
      clearTimeout(timer)
      res.off("close", disconnect)
      controller.abort()
    }
  }
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => res.destroy())
  })
  server.requestTimeout = timeout
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === "string")
    throw new Error("egress listener has no address")
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
        server.closeAllConnections()
      }),
  }
}
