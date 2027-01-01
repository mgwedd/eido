/**
 * The relay's two HTTP surfaces.
 *
 * publicApp (behind Caddy or Tailscale Funnel, reachable from the internet):
 *   /.well-known/*, /register, /authorize, /token, /revoke   SDK OAuth router
 *   POST /consent                                            owner passphrase form
 *   POST /mcp                                                MCP Streamable HTTP, bearer required
 *   GET, DELETE /mcp                                         a gateway's session stream and its end
 *
 * agentApp (bound to the relay's tailnet address only, for the Mac):
 *   GET  /agent/poll?wait=25    long-poll for queued MCP messages
 *   POST /agent/deliver         the Mac's responses
 *
 * The relay holds no credential of the app behind it and runs no tool. A
 * plain relay forwards MCP messages to its one agent, statelessly. A gateway
 * (MCP_RELAY_UPSTREAMS set) answers MCP itself through gateway.ts, keeps a
 * session per client so it can tell it when tools change, and routes tool
 * calls to the agent each tool came from. Each agent keeps its own policy and
 * secrets either way.
 */

import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express"

import {
  mcpAuthRouter,
  getOAuthProtectedResourceMetadataUrl,
} from "@modelcontextprotocol/sdk/server/auth/router.js"
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js"
import { InvalidClientError } from "@modelcontextprotocol/sdk/server/auth/errors.js"
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import {
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js"

import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js"

import type { RelayConfig } from "./config.js"
import { setConsentHeaders } from "./consent.js"
import { randomToken, safeEqual, sha256 } from "./crypto.js"
import { type Caller, Gateway } from "./gateway.js"
import {
  AGENT_OFFLINE,
  AGENT_TIMEOUT,
  AgentHub,
  RELAY_BUSY,
  REPLY_TOO_LARGE,
  TICK_MS,
} from "./hub.js"
import { RelayOAuthProvider } from "./oauth.js"
import type { StateStore } from "./store.js"

export const MAX_POLL_WAIT_SEC = 30

/** Most client sessions a gateway keeps; the least recently used goes first. */
export const MAX_SESSIONS = 50
/** A gateway session with no request and no open stream for this long is closed. */
export const SESSION_IDLE_MS = 24 * 60 * 60_000
/** How often idle sessions are looked for. */
const SWEEP_INTERVAL_MS = 60_000
/** How often the agent listener notes requests that carry no token. */
const NO_TOKEN_LOG_MS = 60 * 60_000
/** Changes that land within this window reach a client as one notification. */
const NOTIFY_DELAY_MS = 250

export interface Relay {
  publicApp: express.Express
  agentApp: express.Express
  /** A plain relay's one agent; undefined for a gateway. */
  hub: AgentHub | undefined
  /** Set when the relay is a gateway. */
  gateway: Gateway | undefined
  /** How many client sessions a gateway holds, for tests. */
  sessionCount(): number
  provider: RelayOAuthProvider
  close(): void
}

export interface CreateRelayOptions {
  store: StateStore
  now?: () => number
  /** Rate limits are on by default; tests that run many flows may relax them. */
  disableRateLimit?: boolean
  /** How long a call waits for an absent agent; shortened by tests. */
  connectWaitMs?: number
  /** A gateway's timings, shortened by tests that watch an upstream drop. */
  gatewayTiming?: {
    onlineGraceMs?: number
    checkIntervalMs?: number
    listWaitMs?: number
    sweepIntervalMs?: number
  }
}

function log(line: string): void {
  process.stderr.write(`${new Date().toISOString()} mcp-relay: ${line}\n`)
}

const FORWARDING_ERRORS = new Set([
  AGENT_OFFLINE,
  AGENT_TIMEOUT,
  RELAY_BUSY,
  REPLY_TOO_LARGE,
])

/**
 * One log line for a request that could not be answered through the relay: the
 * Mac was not connected, did not answer in time, its answer was too large, or
 * the queue was full. It names
 * the MCP method and, for tools/call, the tool; never arguments or results.
 * Errors that come back from the Mac are its own business and are not logged.
 */
export function forwardFailureLine(
  request: JSONRPCMessage,
  reply: JSONRPCMessage | undefined
): string | undefined {
  if (
    !reply ||
    !isJSONRPCErrorResponse(reply) ||
    !FORWARDING_ERRORS.has(reply.error.code)
  )
    return undefined
  if (!isJSONRPCRequest(request)) return undefined
  const name =
    request.method === "tools/call" && typeof request.params?.name === "string"
      ? ` (${request.params.name.slice(0, 64)})`
      : ""
  return `mcp ${request.method.slice(0, 64)}${name}: ${reply.error.message}`
}

/**
 * What the client gets for a request. A tools/call the relay could not get
 * answered is a failed tool result, which Claude shows as such, not a JSON-RPC
 * error, which reads as a broken connector. Logs the failure.
 */
export function clientReply(
  request: JSONRPCMessage,
  reply: JSONRPCMessage
): JSONRPCMessage {
  const line = forwardFailureLine(request, reply)
  if (!line) return reply
  log(line)
  if (
    !isJSONRPCRequest(request) ||
    request.method !== "tools/call" ||
    !isJSONRPCErrorResponse(reply)
  )
    return reply
  return {
    jsonrpc: "2.0",
    id: request.id,
    result: {
      content: [{ type: "text", text: reply.error.message }],
      isError: true,
    },
  }
}

/**
 * The SDK answers a request in a protocol revision it does not speak with
 * 400 and a non-standard error, which tells a newer client to fall back to
 * initialize. Say that plainly instead of looking like a failure.
 */
export function transportErrorLine(message: string): string {
  const m = /Unsupported protocol version: (\S+)/.exec(message)
  if (m)
    return `mcp: client asked for protocol ${m[1]}, which this relay does not speak; answered 400 so it can fall back to an older one`
  return `mcp transport: ${message}`
}

/**
 * Pages the owner's browser loads during sign-in. They come from wherever the
 * owner is, not from Claude's servers, so a client allowlist cannot cover them.
 * The passphrase, its lockout and the rate limits guard them instead.
 */
const BROWSER_PATHS = new Set(["/authorize", "/consent"])

function isBrowserPath(path: string): boolean {
  const p = path.toLowerCase().replace(/\/+$/, "")
  return BROWSER_PATHS.has(p)
}

function securityHeaders(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("Referrer-Policy", "no-referrer")
  res.setHeader("Cache-Control", "no-store")
  next()
}

export function createRelay(
  config: RelayConfig,
  opts: CreateRelayOptions
): Relay {
  const now = opts.now ?? Date.now
  const upstreams = config.upstreams
  const gateway = upstreams
    ? new Gateway({
        upstreams: upstreams.map((u) => ({
          name: u.name,
          label: u.label,
          ...(u.startCommand === undefined
            ? {}
            : { startCommand: u.startCommand }),
        })),
        onMac: config.onMac ?? false,
        requestTimeoutMs: config.requestTimeoutMs,
        version: RELAY_VERSION,
        ...opts.gatewayTiming,
        ...(opts.connectWaitMs === undefined
          ? {}
          : { connectWaitMs: opts.connectWaitMs }),
        ...(opts.now ? { now: opts.now } : {}),
        log: (line) => log(line),
      })
    : undefined
  const hub = gateway
    ? undefined
    : new AgentHub({
        requestTimeoutMs: config.requestTimeoutMs,
        serviceName: config.serviceName,
        onMac: config.onMac ?? false,
        ...(config.startCommand === undefined
          ? {}
          : { startCommand: config.startCommand }),
        ...(opts.connectWaitMs === undefined
          ? {}
          : { connectWaitMs: opts.connectWaitMs }),
        ...(opts.now ? { now: opts.now } : {}),
      })
  // A gateway ticks its own hubs.
  const ticker = hub ? setInterval(() => hub.tick(), TICK_MS) : undefined
  ticker?.unref()
  const scopes = upstreams ? upstreams.map((u) => u.name) : [config.scope]
  const provider = new RelayOAuthProvider({
    publicUrl: config.publicUrl,
    resourceUrl: config.resourceUrl,
    redirectUris: config.redirectUris,
    ownerPassphraseHash: config.ownerPassphraseHash,
    serviceName: config.serviceName,
    consentPurpose: config.consentPurpose,
    scope: config.scope,
    ...(upstreams
      ? {
          upstreams: upstreams.map((u) => ({
            name: u.name,
            label: u.label,
            purpose: u.purpose,
            ...(u.passphraseHash ? { passphraseHash: u.passphraseHash } : {}),
          })),
        }
      : {}),
    accessTokenTtlSec: config.accessTokenTtlSec,
    refreshTokenTtlSec: config.refreshTokenTtlSec,
    maxClients: config.maxClients,
    store: opts.store,
    ...(opts.now ? { now: opts.now } : {}),
  })

  // ------------------------------------------------------------ public ---
  const publicApp = express()
  publicApp.disable("x-powered-by")
  // The TLS proxy (Caddy, or Tailscale on the Mac) sets X-Forwarded-For.
  // Trust only that proxy, so rate limits and the allowlist key on the real
  // client address and nobody can spoof it. Default "loopback"; the container
  // uses one hop, because Tailscale reaches it through the runtime's port
  // forward and overwrites the header.
  publicApp.set("trust proxy", config.trustProxy)
  const allowed = config.allowedClients
  if (allowed) {
    publicApp.use((req, res, next) => {
      if (isBrowserPath(req.path) || allowed.allows(req.ip)) {
        next()
        return
      }
      log(
        `refused ${req.method} ${req.path} from ${req.ip ?? "unknown"}: not in MCP_RELAY_ALLOWED_CLIENTS`
      )
      res.status(403).type("text").send("Forbidden")
    })
  }
  publicApp.use(hostHeaderValidation([config.publicUrl.hostname]))
  publicApp.use(securityHeaders)

  // The stored client secret is a digest, so check the presented secret here,
  // in constant time, and hand the SDK's own client authentication the digest.
  publicApp.post(
    ["/token", "/revoke"],
    express.urlencoded({ extended: false, limit: "16kb" }),
    (req: Request, res: Response, next: NextFunction) => {
      const body = (req.body ?? {}) as Record<string, unknown>
      const check = provider.checkClientSecret(
        body.client_id,
        body.client_secret
      )
      if (check.kind === "invalid") {
        res
          .status(400)
          .json(
            new InvalidClientError("Invalid client_secret").toResponseObject()
          )
        return
      }
      if (check.kind === "ok") body.client_secret = check.storedSecret
      next()
    }
  )

  const rateLimit = opts.disableRateLimit ? { rateLimit: false as const } : {}
  publicApp.use(
    mcpAuthRouter({
      provider,
      issuerUrl: config.publicUrl,
      baseUrl: config.publicUrl,
      resourceServerUrl: config.resourceUrl,
      scopesSupported: scopes,
      resourceName: `${config.serviceName} (via relay)`,
      authorizationOptions: { ...rateLimit },
      tokenOptions: { ...rateLimit },
      revocationOptions: { ...rateLimit },
      clientRegistrationOptions: { ...rateLimit },
    })
  )

  publicApp.post(
    "/consent",
    express.urlencoded({ extended: false, limit: "4kb" }),
    async (req, res) => {
      setConsentHeaders(res, config.redirectUris)
      // The pending id is an unguessable single-use value in the form; a
      // cross-site POST is refused outright as a second layer.
      const origin = req.get("origin")
      if (origin !== undefined && origin !== config.publicUrl.origin) {
        res.status(403).type("text").send("Cross-site request refused.")
        return
      }
      const body = (req.body ?? {}) as Record<string, unknown>
      const pendingId = typeof body.pending === "string" ? body.pending : ""
      const passphrase =
        typeof body.passphrase === "string" ? body.passphrase : ""
      const allow = body.decision === "allow"
      // A gateway's page sends the ticked upstreams as repeated "scope" fields,
      // and any upstream passphrase as passphrase_<name>.
      const ticked = (
        Array.isArray(body.scope) ? body.scope : [body.scope]
      ).filter((v): v is string => typeof v === "string")
      const passphrases: Record<string, string> = {}
      for (const name of scopes) {
        const v = body[`passphrase_${name}`]
        if (typeof v === "string") passphrases[name] = v
      }
      try {
        const outcome = await provider.completeConsent(
          pendingId,
          passphrase,
          allow,
          { scopes: ticked, passphrases }
        )
        if (outcome.kind === "redirect") {
          log(allow ? "consent granted" : "consent denied")
          res.redirect(302, outcome.location)
        } else if (outcome.kind === "page") {
          if (outcome.status === 401) log("consent: wrong passphrase")
          if (outcome.status === 429) log("consent: locked out or busy")
          res.status(outcome.status).type("html").send(outcome.html)
        } else {
          res.status(outcome.status).type("text").send(outcome.message)
        }
      } catch (err) {
        log(`consent error: ${err instanceof Error ? err.message : "unknown"}`)
        res.status(500).type("text").send("Something went wrong.")
      }
    }
  )

  // The bearer check answers 401 itself; note it, never the token.
  publicApp.use("/mcp", (req, res, next) => {
    res.on("finish", () => {
      if (res.statusCode === 401) {
        log(
          `mcp: 401 for ${req.method} (${req.get("authorization") === undefined ? "no token" : "token not accepted"})`
        )
      }
    })
    next()
  })

  const bearer = requireBearerAuth({
    verifier: provider,
    // A gateway token needs any one upstream's scope; gatewayScopes checks that.
    requiredScopes: gateway ? [] : [config.scope],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(
      config.resourceUrl
    ),
    // RFC 8707 audience check: a token issued for any other resource is refused,
    // not just one this relay never issued.
    expectedResource: config.resourceUrl,
  })

  const sessions = new Map<string, GatewaySession>()
  if (gateway) {
    serveGateway(publicApp, gateway, sessions, {
      bearer,
      scopes,
      now,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(
        config.resourceUrl
      ),
      sweepIntervalMs: opts.gatewayTiming?.sweepIntervalMs ?? SWEEP_INTERVAL_MS,
    })
  }

  publicApp.post(
    "/mcp",
    bearer,
    express.json({ limit: "1mb" }),
    async (req, res) => {
      if (!hub) return
      // Stateless Streamable HTTP: one transport per POST, JSON responses only.
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      transport.onmessage = (message, extra) => {
        void hub
          .forward(message, extra?.authInfo?.clientId)
          .then((reply) =>
            reply ? transport.send(clientReply(message, reply)) : undefined
          )
          .catch((err: unknown) =>
            log(
              `forward failed: ${err instanceof Error ? err.message : "unknown"}`
            )
          )
      }
      transport.onerror = (err) => log(transportErrorLine(err.message))
      res.on("close", () => {
        void transport.close()
      })
      try {
        await transport.start()
        await transport.handleRequest(req, res, req.body)
      } catch (err) {
        log(
          `mcp request failed: ${err instanceof Error ? err.message : "unknown"}`
        )
        if (!res.headersSent)
          res.status(500).json({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: "Internal error" },
          })
      }
    }
  )

  // Stateless: no standalone SSE stream and no sessions to delete.
  publicApp.all("/mcp", (_req, res) => {
    res.setHeader("Allow", "POST")
    res.status(405).json({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "Method not allowed" },
    })
  })

  publicApp.use((_req, res) => {
    res.status(404).type("text").send("Not found")
  })

  // ------------------------------------------------------------- agent ---
  const agentApp = express()
  agentApp.disable("x-powered-by")
  agentApp.use(securityHeaders)
  // On the Mac the watchdog asks this listener every minute, with no token,
  // whether it answers. Noting each one would push everything else out of the log.
  let noTokenLogAt = Number.NEGATIVE_INFINITY
  agentApp.use((req, res, next) => {
    const header = req.get("authorization") ?? ""
    const m = /^Bearer (\S+)$/.exec(header)
    const agentHub = m?.[1] ? agentHubFor(sha256(m[1])) : undefined
    if (!agentHub) {
      if (header !== "") {
        log("agent: rejected a request whose token is not accepted")
      } else if (now() - noTokenLogAt >= NO_TOKEN_LOG_MS) {
        noTokenLogAt = now()
        log(
          "agent: rejected a request with no token (noted at most once an hour)"
        )
      }
      res.status(401).json({ error: "unauthorized" })
      return
    }
    res.locals.hub = agentHub
    next()
  })

  /** The hub whose agent holds this token: the one agent, or the gateway upstream it belongs to. */
  function agentHubFor(digest: Buffer): AgentHub | undefined {
    if (!upstreams)
      return hub && safeEqual(digest, config.agentTokenHash) ? hub : undefined
    let found: AgentHub | undefined
    // Compare with every upstream's hash, not stopping at a match.
    for (const u of upstreams)
      if (safeEqual(digest, u.agentTokenHash)) found = gateway?.hub(u.name)
    return found
  }

  agentApp.get("/agent/poll", async (req, res) => {
    const requested = Number(req.query.wait ?? 25)
    const waitSec = Number.isFinite(requested)
      ? Math.min(Math.max(requested, 0), MAX_POLL_WAIT_SEC)
      : 25
    const abort = new AbortController()
    res.on("close", () => abort.abort())
    const agentHub = res.locals.hub as AgentHub
    const messages = await agentHub.poll(waitSec * 1000, abort.signal)
    if (res.writableEnded || res.destroyed) {
      agentHub.requeue(messages)
      return
    }
    if (messages.length === 0) {
      res.status(204).end()
    } else {
      res.status(200).json(messages)
    }
  })

  agentApp.post(
    "/agent/deliver",
    express.json({ limit: "4mb" }),
    (req, res) => {
      const body: unknown = req.body
      const messages = Array.isArray(body) ? body : [body]
      ;(res.locals.hub as AgentHub).deliver(messages)
      res.status(204).end()
    }
  )

  agentApp.use((_req, res) => {
    res.status(404).json({ error: "not found" })
  })

  return {
    publicApp,
    agentApp,
    hub,
    gateway,
    provider,
    sessionCount: () => sessions.size,
    close: () => {
      clearInterval(ticker)
      hub?.close()
      gateway?.close()
      // Closing the hubs answered what was waiting, but those replies are sent
      // in promise callbacks. Close the sessions only after they have run.
      const open = [...sessions.values()]
      sessions.clear()
      setImmediate(() => {
        for (const s of open) void s.transport.close()
      })
    },
  }
}

export const RELAY_VERSION = "0.2.0"

interface GatewaySession {
  transport: StreamableHTTPServerTransport
  /** The OAuth client that opened it; no other client may use it. */
  clientId: string
  /** The upstreams the latest request's token covered, for notifications. */
  scopes: string[]
  lastUsed: number
  /** Whether the client holds the GET stream open; such a session is not idle. */
  streaming: boolean
  notifyTimer: NodeJS.Timeout | undefined
}

interface GatewayRoutes {
  bearer: express.RequestHandler
  scopes: string[]
  now: () => number
  resourceMetadataUrl: string
  sweepIntervalMs: number
}

/**
 * The gateway's /mcp. Streamable HTTP with sessions: initialize opens one,
 * the client may hold a GET stream open on it to hear
 * notifications/tools/list_changed, and DELETE ends it. Every request still
 * needs a valid bearer token, and a session answers only the OAuth client
 * that opened it. Responses are plain JSON.
 */
function serveGateway(
  app: express.Express,
  gateway: Gateway,
  sessions: Map<string, GatewaySession>,
  r: GatewayRoutes
): void {
  const covered = (auth: AuthInfo | undefined): string[] =>
    (auth?.scopes ?? []).filter((s) => r.scopes.includes(s))

  const drop = (id: string): void => {
    const s = sessions.get(id)
    if (!s) return
    sessions.delete(id)
    clearTimeout(s.notifyTimer)
    void s.transport.close()
  }

  const sweep = setInterval(() => {
    const cutoff = r.now() - SESSION_IDLE_MS
    for (const [id, s] of sessions)
      if (!s.streaming && s.lastUsed < cutoff) drop(id)
  }, r.sweepIntervalMs)
  sweep.unref()

  /** Close the least recently used sessions until there is room for one more, idle ones first. */
  const makeRoom = (): void => {
    while (sessions.size >= MAX_SESSIONS) {
      const byAge = [...sessions].sort(
        ([, a], [, b]) =>
          Number(a.streaming) - Number(b.streaming) || a.lastUsed - b.lastUsed
      )
      const oldest = byAge[0]
      if (!oldest) return
      drop(oldest[0])
    }
  }

  gateway.onToolsChanged((upstream) => {
    for (const s of sessions.values()) {
      if (!s.scopes.includes(upstream) || s.notifyTimer) continue
      s.notifyTimer = setTimeout(() => {
        s.notifyTimer = undefined
        // Sent on the session's GET stream if one is open, and dropped if not:
        // the client sees the new list the next time it asks.
        s.transport
          .send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })
          .catch(() => undefined)
      }, NOTIFY_DELAY_MS)
      s.notifyTimer.unref()
    }
  })

  const gatewayScopes = (
    req: Request,
    res: Response,
    next: NextFunction
  ): void => {
    if (covered(req.auth).length > 0) {
      next()
      return
    }
    res.setHeader(
      "WWW-Authenticate",
      `Bearer error="insufficient_scope", scope="${r.scopes.join(" ")}", resource_metadata="${r.resourceMetadataUrl}"`
    )
    res.status(403).json({
      error: "insufficient_scope",
      error_description: "This token covers nothing this relay serves",
    })
  }

  const handle = async (req: Request, res: Response): Promise<void> => {
    const auth = req.auth
    if (!auth) return
    const sessionId = req.get("mcp-session-id")
    if (sessionId !== undefined) {
      const s = sessions.get(sessionId)
      // A session another client opened reads exactly like one that does not exist.
      if (!s || s.clientId !== auth.clientId) {
        log(`mcp: 404 for ${req.method}, unknown session`)
        res.status(404).json({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "Session not found" },
        })
        return
      }
      s.scopes = covered(auth)
      s.lastUsed = r.now()
      // A second GET is refused (409) and must not end the first one's claim.
      if (req.method === "GET" && !s.streaming) {
        s.streaming = true
        res.on("close", () => {
          s.streaming = false
          s.lastUsed = r.now()
        })
      }
      await s.transport.handleRequest(req, res, req.body)
      return
    }
    if (req.method !== "POST") {
      res.status(400).json({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32000,
          message: "Bad Request: No valid session ID provided",
        },
      })
      return
    }

    // No session yet: the transport accepts only initialize here, which opens one.
    const clientId = auth.clientId
    const transport: StreamableHTTPServerTransport =
      new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomToken(),
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          makeRoom()
          sessions.set(id, {
            transport,
            clientId,
            scopes: covered(auth),
            lastUsed: r.now(),
            streaming: false,
            notifyTimer: undefined,
          })
        },
        onsessionclosed: (id) => drop(id),
      })
    const given: Caller["given"] = new Map()
    transport.onmessage = (message, extra) => {
      void gateway
        .handle(message, covered(extra?.authInfo), {
          id: transport.sessionId ?? "",
          given,
        })
        .then((reply) =>
          reply ? transport.send(clientReply(message, reply)) : undefined
        )
        .catch((err: unknown) =>
          log(`gateway: ${err instanceof Error ? err.message : "unknown"}`)
        )
    }
    transport.onerror = (err) => log(transportErrorLine(err.message))
    await transport.handleRequest(req, res, req.body)
    if (transport.sessionId === undefined || !sessions.has(transport.sessionId))
      void transport.close()
  }

  app.all(
    "/mcp",
    r.bearer,
    gatewayScopes,
    express.json({ limit: "1mb" }),
    async (req, res) => {
      try {
        await handle(req, res)
      } catch (err) {
        log(
          `mcp request failed: ${err instanceof Error ? err.message : "unknown"}`
        )
        if (!res.headersSent)
          res.status(500).json({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: "Internal error" },
          })
      }
    }
  )
}
