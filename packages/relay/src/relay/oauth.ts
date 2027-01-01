/**
 * OAuth 2.1 authorization server for the relay, implementing the MCP SDK's
 * OAuthServerProvider so the SDK's router serves the standard endpoints
 * (metadata, dynamic client registration, authorize, token, revoke) and does
 * PKCE verification.
 *
 * Single owner, single scope. What this adds on top of the SDK:
 *   - Registration only for redirect URIs on an allowlist (Claude's callback by
 *     default), and a cap on registered clients.
 *   - A consent page that requires the owner passphrase (scrypt-hashed in
 *     config), with a lockout after repeated failures.
 *   - Opaque 256-bit tokens, stored only as SHA-256 digests. A confidential
 *     client's secret is stored the same way and checked in constant time
 *     (checkClientSecret), so the state file holds no usable credential.
 *   - Codes: 60 seconds, single use, bound to client, redirect URI, PKCE
 *     challenge and resource. Reuse revokes everything issued from the code.
 *   - Access tokens: 1 hour, memory only. Refresh tokens: 30 days, rotated on
 *     every use; presenting a rotated-away token revokes the whole family,
 *     except the immediately previous one: for a short grace window until a
 *     token issued in its place is refreshed, and for up to three days if
 *     nothing issued in its place has been used at all (D-022).
 *   - Every token is bound to the relay's /mcp resource (RFC 8707), and /mcp
 *     checks that binding (server.ts).
 *   - One scope per relay, configurable, so two relays never grant the same one.
 *     A gateway grants one scope per upstream instead, and the owner ticks on
 *     the consent page which of them a grant covers. An upstream may have its
 *     own passphrase, asked for on top of the owner's when it is ticked.
 */
/* eslint-disable @typescript-eslint/require-await -- the SDK's interface is async, and a throw must reject */

import type { Response } from "express"

import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js"
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
  ServerError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js"
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js"
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js"
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js"

import {
  renderConsentPage,
  setConsentHeaders,
  type ConsentChoice as ConsentPageChoice,
} from "./consent.js"
import {
  randomToken,
  safeEqual,
  sha256,
  sha256Hex,
  verifyPassphrase,
} from "./crypto.js"
import { RELAY_SCOPE } from "./config.js"
import type {
  RefreshRecord,
  RelayStateData,
  StateStore,
  UsedRefreshRecord,
} from "./store.js"

const CODE_TTL_MS = 60_000
const PENDING_TTL_MS = 10 * 60_000
const USED_CODE_TTL_MS = 10 * 60_000
const MAX_PENDING = 50
export const LOCKOUT_WINDOW_MS = 15 * 60_000
export const LOCKOUT_FAILURES = 5
/** How long a just-rotated refresh token still gets a new pair: a lost response or two refreshes at once. */
export const REFRESH_GRACE_SEC = 60
/**
 * How long a rotated refresh token may be redeemed when nothing issued in its
 * place has been used, so that its client probably never got the answer: a Mac
 * that slept from Friday evening to Monday. Counted from the first rotation; a
 * repeat does not extend it.
 */
export const UNANSWERED_REFRESH_SEC = 3 * 86_400

export interface RelayOAuthOptions {
  publicUrl: URL
  resourceUrl: URL
  redirectUris: string[]
  ownerPassphraseHash: string
  /** What the relay fronts, for the consent page; default "MCP server". */
  serviceName?: string
  /** What a client may do, for the consent page. */
  consentPurpose?: string
  /** The one scope this relay grants; default RELAY_SCOPE. Ignored when upstreams is set. */
  scope?: string
  /** A gateway's upstreams: each name is a scope the owner may tick on the consent page. */
  upstreams?: ConsentUpstream[]
  accessTokenTtlSec: number
  refreshTokenTtlSec: number
  maxClients: number
  store: StateStore
  /** Milliseconds since epoch; injectable for tests. */
  now?: () => number
  /** Where event lines go; default stderr. A line never holds a token or secret. */
  log?: (line: string) => void
}

interface PendingConsent {
  clientId: string
  clientName: string
  redirectUri: string
  codeChallenge: string
  state: string | undefined
  scopes: string[]
  resource: string
  expiresAt: number
}

interface CodeRecord {
  clientId: string
  redirectUri: string
  codeChallenge: string
  scopes: string[]
  resource: string
  expiresAt: number
}

interface AccessRecord {
  clientId: string
  familyId: string
  scopes: string[]
  resource: string
  /** Seconds since epoch. */
  expiresAt: number
  /** Hash of the refresh token it was issued for, unless a sign-in issued it. */
  issuedFor: string | undefined
}

export interface ConsentUpstream {
  name: string
  label: string
  purpose: string
  passphraseHash?: string
}

/** What the owner chose on a gateway's consent page. */
export interface ConsentChoice {
  /** The upstreams ticked. */
  scopes?: readonly string[]
  /** Passphrases typed for upstreams that have their own, by upstream name. */
  passphrases?: Readonly<Record<string, string>>
}

export type ConsentOutcome =
  | { kind: "redirect"; location: string }
  | { kind: "page"; status: number; html: string }
  | { kind: "error"; status: number; message: string }

async function checkPassphrase(
  passphrase: string,
  hash: string
): Promise<boolean> {
  return (
    passphrase.length > 0 &&
    passphrase.length <= 1024 &&
    (await verifyPassphrase(passphrase, hash))
  )
}

const ALLOWED_AUTH_METHODS = new Set([
  "none",
  "client_secret_post",
  "client_secret_basic",
])
const ALLOWED_GRANTS = new Set(["authorization_code", "refresh_token"])

/**
 * Marks a stored client secret as a digest. The SDK's client authentication
 * compares the stored value to the request's with plain equality, so the relay
 * checks the presented secret against the digest first and then hands the SDK
 * the digest (checkClientSecret); a client presenting the digest itself fails
 * that first check.
 */
export const CLIENT_SECRET_DIGEST_PREFIX = "sha256:"

function digestSecret(secret: string): string {
  return `${CLIENT_SECRET_DIGEST_PREFIX}${sha256Hex(secret)}`
}

/** The outcome of checking a token or revocation request's client secret. */
export type ClientSecretCheck =
  { kind: "skip" } | { kind: "ok"; storedSecret: string } | { kind: "invalid" }

function reason(err: unknown): string {
  return err instanceof Error ? err.message : "unknown"
}

function normalizeUri(uri: string): string {
  return new URL(uri).href
}

export class RelayOAuthProvider implements OAuthServerProvider {
  private readonly opts: RelayOAuthOptions
  private readonly now: () => number
  private readonly allowedRedirects: Set<string>
  /** Every scope this relay grants: its one scope, or one per upstream. */
  private readonly scopes: string[]
  private readonly upstreams: Map<string, ConsentUpstream> | undefined
  private state: RelayStateData

  private readonly pending = new Map<string, PendingConsent>()
  private readonly codes = new Map<string, CodeRecord>()
  private readonly usedCodes = new Map<
    string,
    { familyId: string; expiresAt: number }
  >()
  private access = new Map<string, AccessRecord>()
  /** Something in force here is not in the file yet, because saving it failed. */
  private unsaved = false
  private failures: number[] = []
  private verifying = false

  constructor(opts: RelayOAuthOptions) {
    this.opts = opts
    this.now = opts.now ?? Date.now
    this.allowedRedirects = new Set(opts.redirectUris.map(normalizeUri))
    this.upstreams = opts.upstreams
      ? new Map(opts.upstreams.map((u) => [u.name, u]))
      : undefined
    this.scopes = opts.upstreams
      ? opts.upstreams.map((u) => u.name)
      : [opts.scope ?? RELAY_SCOPE]
    this.state = opts.store.load()
    // State written before secrets were digested holds them in cleartext.
    let migrated = false
    for (const client of Object.values(this.state.clients)) {
      if (
        client.client_secret &&
        !client.client_secret.startsWith(CLIENT_SECRET_DIGEST_PREFIX)
      ) {
        client.client_secret = digestSecret(client.client_secret)
        migrated = true
      }
    }
    // A gateway's grants cover only the upstreams it serves now: one taken off
    // drops out at once, so adding it back later (perhaps for another agent)
    // needs a new consent. A grant left with none ends.
    if (this.upstreams) {
      for (const r of Object.values(this.state.refreshTokens)) {
        const kept = r.scopes.filter((s) => this.scopes.includes(s))
        if (kept.length === r.scopes.length) continue
        migrated = true
        if (kept.length === 0)
          this.revokeFamily(r.familyId, "its upstreams were removed")
        else r.scopes = kept
      }
    }
    if (migrated) this.saveOrKeep()
  }

  /**
   * Checks the client secret on a token or revocation request before the SDK's
   * own client authentication runs. "skip" leaves the request to the SDK (no
   * client id, an unknown client, a public client, or no secret presented);
   * "ok" means the secret matched and the SDK should be given storedSecret in
   * its place; "invalid" means refuse the request.
   */
  checkClientSecret(clientId: unknown, presented: unknown): ClientSecretCheck {
    if (typeof clientId !== "string") return { kind: "skip" }
    const stored = this.liveClient(clientId)?.client_secret
    if (!stored || typeof presented !== "string") return { kind: "skip" }
    const expected = Buffer.from(
      stored.slice(CLIENT_SECRET_DIGEST_PREFIX.length),
      "hex"
    )
    const ok =
      stored.startsWith(CLIENT_SECRET_DIGEST_PREFIX) &&
      expected.length === 32 &&
      safeEqual(sha256(presented), expected)
    return ok ? { kind: "ok", storedSecret: stored } : { kind: "invalid" }
  }

  /** The configured service name and purpose, for the consent page. */
  private consentText(): { serviceName?: string; purpose?: string } {
    return {
      ...(this.opts.serviceName === undefined
        ? {}
        : { serviceName: this.opts.serviceName }),
      ...(this.opts.consentPurpose === undefined
        ? {}
        : { purpose: this.opts.consentPurpose }),
    }
  }

  // ------------------------------------------------------------- clients ---

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId: string) => this.liveClient(clientId),
      registerClient: (client) => this.registerClient(client),
    }
  }

  /**
   * A registered client, but only while every redirect URI it registered is
   * still on MCP_RELAY_REDIRECT_URIS. Taking a URI off that allowlist cuts
   * off the clients that registered it: they can no longer authorize, refresh
   * or use their access tokens.
   */
  private liveClient(clientId: string): OAuthClientInformationFull | undefined {
    const client = this.state.clients[clientId]
    if (!client) return undefined
    if (
      !client.redirect_uris.every((u) =>
        this.allowedRedirects.has(normalizeUri(String(u)))
      )
    )
      return undefined
    // The SDK refuses an authorization request for a scope the client did not
    // register. Scopes are the relay's, not the client's, so a client always
    // carries the relay's current set: one registered before an upstream was
    // added can still ask for it.
    return { ...client, scope: this.scopes.join(" ") }
  }

  private registerClient(
    client: Omit<
      OAuthClientInformationFull,
      "client_id" | "client_id_issued_at"
    > &
      Partial<
        Pick<OAuthClientInformationFull, "client_id" | "client_id_issued_at">
      >
  ): OAuthClientInformationFull {
    const uris = client.redirect_uris.map(String)
    if (
      uris.length === 0 ||
      !uris.every((u) => this.allowedRedirects.has(normalizeUri(u)))
    ) {
      throw new InvalidClientMetadataError(
        "redirect_uris must be on this relay's allowlist"
      )
    }
    const method = client.token_endpoint_auth_method ?? "client_secret_basic"
    if (!ALLOWED_AUTH_METHODS.has(method)) {
      throw new InvalidClientMetadataError(
        `token_endpoint_auth_method ${method} is not supported`
      )
    }
    const grants = client.grant_types ?? ["authorization_code", "refresh_token"]
    if (!grants.every((g) => ALLOWED_GRANTS.has(g))) {
      throw new InvalidClientMetadataError(
        "only authorization_code and refresh_token grants are supported"
      )
    }
    if (
      client.response_types &&
      !client.response_types.every((t) => t === "code")
    ) {
      throw new InvalidClientMetadataError(
        "only the code response type is supported"
      )
    }
    if (!client.client_id) {
      throw new InvalidClientMetadataError(
        "registration did not produce a client id"
      )
    }

    const registered = {
      ...client,
      client_id: client.client_id,
      client_name: client.client_name?.slice(0, 100),
      redirect_uris: uris,
      grant_types: grants,
      response_types: ["code"],
      token_endpoint_auth_method: method,
      scope: this.scopes.join(" "),
      // A secret that silently expired would break refresh for a long-lived
      // connector. Refresh-token lifetime already bounds the grant.
      ...(client.client_secret ? { client_secret_expires_at: 0 } : {}),
    } as OAuthClientInformationFull
    this.prune()
    this.saveOrUndo(() => {
      this.makeRoomForClient()
      // Store only the secret's digest; the client gets the secret once, in the
      // registration response.
      this.state.clients[registered.client_id] = registered.client_secret
        ? {
            ...registered,
            client_secret: digestSecret(registered.client_secret),
          }
        : registered
      this.touch(registered.client_id)
    })
    this.log(
      `client registered ${registered.client_id} (${Object.keys(this.state.clients).length} of ${this.opts.maxClients})`
    )
    return registered
  }

  /**
   * Claude registers a new client for each fresh connection, so a full list
   * makes room rather than refusing: the least recently used client with no
   * live grant goes, and if every client has one, the least recently used of
   * all, with its grant.
   */
  private makeRoomForClient(): void {
    const lastUsed = (id: string): number =>
      this.state.clientLastUsed[id] ??
      this.state.clients[id]?.client_id_issued_at ??
      0
    let ids = Object.keys(this.state.clients)
    while (ids.length >= this.opts.maxClients && ids.length > 0) {
      const idle = ids.filter((id) => !this.hasLiveFamily(id))
      const victim = (idle.length > 0 ? idle : ids).sort(
        (a, b) => lastUsed(a) - lastUsed(b)
      )[0]
      if (victim === undefined) return
      this.log(
        `client evicted ${victim}: registration limit reached, ${idle.length > 0 ? "it had no live grant" : "every client had a live grant"}`
      )
      for (const r of Object.values(this.state.refreshTokens)) {
        if (r.clientId === victim)
          this.revokeFamily(r.familyId, "client evicted")
      }
      delete this.state.clients[victim]
      delete this.state.clientLastUsed[victim]
      ids = Object.keys(this.state.clients)
    }
  }

  /** Note that a client was just used; saved with the next state change. */
  private touch(clientId: string): void {
    this.state.clientLastUsed[clientId] = Math.floor(this.now() / 1000)
  }

  private hasLiveFamily(clientId: string): boolean {
    return Object.values(this.state.refreshTokens).some(
      (r) => r.clientId === clientId
    )
  }

  // ------------------------------------------------------- authorization ---

  private resolveResource(resource: URL | string | undefined): string {
    const expected = this.opts.resourceUrl.href
    if (resource === undefined) return expected
    const href = new URL(String(resource)).href.replace(/#.*$/, "")
    if (href === expected || href === this.opts.publicUrl.href) return expected
    throw new InvalidTargetError("resource is not this relay's MCP endpoint")
  }

  private resolveScopes(scopes: string[] | undefined): string[] {
    if (!scopes || scopes.length === 0) return [...this.scopes]
    const unknown = scopes.filter((s) => !this.scopes.includes(s))
    if (unknown.length > 0) {
      throw new InvalidScopeError(
        this.scopes.length === 1
          ? `only the "${this.scopes[0]}" scope is available`
          : `available scopes: ${this.scopes.map((s) => `"${s}"`).join(", ")}`
      )
    }
    return this.scopes.filter((s) => scopes.includes(s))
  }

  /** The choices a gateway's consent page offers for a request's scopes. */
  private choicesFor(
    scopes: readonly string[]
  ): ConsentPageChoice[] | undefined {
    if (!this.upstreams) return undefined
    const upstreams = this.upstreams
    return scopes.flatMap((name) => {
      const u = upstreams.get(name)
      return u
        ? [
            {
              name,
              label: u.label,
              purpose: u.purpose,
              checked: true,
              needsPassphrase: u.passphraseHash !== undefined,
            },
          ]
        : []
    })
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response
  ): Promise<void> {
    const resource = this.resolveResource(params.resource)
    const scopes = this.resolveScopes(params.scopes)
    this.prune()
    this.touch(client.client_id)
    while (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value
      if (oldest === undefined) break
      this.pending.delete(oldest)
    }
    const pendingId = randomToken()
    this.pending.set(pendingId, {
      clientId: client.client_id,
      clientName: client.client_name ?? client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes,
      resource,
      expiresAt: this.now() + PENDING_TTL_MS,
    })
    setConsentHeaders(res, this.opts.redirectUris)
    res
      .status(200)
      .type("html")
      .send(
        renderConsentPage({
          pendingId,
          clientName: client.client_name ?? "",
          redirectUri: params.redirectUri,
          ...this.consentText(),
          ...this.choiceView(scopes, undefined),
        })
      )
  }

  /** The choices to show, ticked as the owner last left them when `ticked` is given. */
  private choiceView(
    scopes: readonly string[],
    ticked: readonly string[] | undefined
  ): { choices?: ConsentPageChoice[] } {
    const choices = this.choicesFor(scopes)
    if (!choices) return {}
    return {
      choices: ticked
        ? choices.map((c) => ({ ...c, checked: ticked.includes(c.name) }))
        : choices,
    }
  }

  /** Whether the consent form is locked after repeated wrong passphrases. */
  isLockedOut(): boolean {
    this.prune()
    return this.failures.length >= LOCKOUT_FAILURES
  }

  /**
   * Answer the consent form. Deny redirects with access_denied. Allow checks
   * the passphrase; a wrong one re-renders the page and counts toward the
   * lockout, a right one redirects to the client with a single-use code.
   */
  async completeConsent(
    pendingId: string,
    passphrase: string,
    allow: boolean,
    choice: ConsentChoice = {}
  ): Promise<ConsentOutcome> {
    this.prune()
    const p = this.pending.get(pendingId)
    if (!p) {
      return {
        kind: "error",
        status: 400,
        message: "This sign-in request has expired. Start again from Claude.",
      }
    }

    if (!allow) {
      this.pending.delete(pendingId)
      return {
        kind: "redirect",
        location: this.redirectWith(p, { error: "access_denied" }),
      }
    }

    // A gateway grants what the owner ticked, from what the client asked for.
    const ticked = this.upstreams
      ? p.scopes.filter((s) => (choice.scopes ?? []).includes(s))
      : p.scopes
    const page = (status: number, message: string): ConsentOutcome => ({
      kind: "page",
      status,
      html: renderConsentPage({
        pendingId,
        clientName: p.clientName,
        redirectUri: p.redirectUri,
        message,
        ...this.consentText(),
        ...this.choiceView(p.scopes, this.upstreams ? ticked : undefined),
      }),
    })
    if (ticked.length === 0)
      return page(400, "Tick at least one server, or choose Deny.")

    if (this.failures.length >= LOCKOUT_FAILURES) {
      return page(
        429,
        "Too many wrong passphrases. Wait 15 minutes, then try again."
      )
    }
    if (this.verifying)
      return page(
        429,
        "Another attempt is being checked. Try again in a moment."
      )

    this.verifying = true
    let ok = false
    let wrong: string | undefined
    try {
      ok = await checkPassphrase(passphrase, this.opts.ownerPassphraseHash)
      // Every ticked upstream with its own passphrase must have it right too.
      for (const name of ok ? ticked : []) {
        const hash = this.upstreams?.get(name)?.passphraseHash
        if (hash === undefined) continue
        if (!(await checkPassphrase(choice.passphrases?.[name] ?? "", hash))) {
          wrong = this.upstreams?.get(name)?.label ?? name
          ok = false
          break
        }
      }
    } finally {
      this.verifying = false
    }
    if (!ok) {
      this.failures.push(this.now())
      return page(
        401,
        wrong
          ? `The ${wrong} passphrase is not right.`
          : "That passphrase is not right."
      )
    }

    this.failures = []
    this.pending.delete(pendingId)
    const code = randomToken("trc_")
    this.codes.set(sha256Hex(code), {
      clientId: p.clientId,
      redirectUri: p.redirectUri,
      codeChallenge: p.codeChallenge,
      scopes: ticked,
      resource: p.resource,
      expiresAt: this.now() + CODE_TTL_MS,
    })
    return { kind: "redirect", location: this.redirectWith(p, { code }) }
  }

  private redirectWith(
    p: PendingConsent,
    params: Record<string, string>
  ): string {
    const url = new URL(p.redirectUri)
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    if (p.state !== undefined) url.searchParams.set("state", p.state)
    url.searchParams.set("iss", this.opts.publicUrl.href)
    return url.href
  }

  // ---------------------------------------------------------------- codes ---

  private takeCode(
    client: OAuthClientInformationFull,
    code: string,
    consume: boolean
  ): CodeRecord {
    this.prune()
    const h = sha256Hex(code)
    const rec = this.codes.get(h)
    if (!rec) {
      const used = this.usedCodes.get(h)
      if (used) {
        this.revokeFamily(used.familyId, "authorization code reused")
        this.saveOrKeep()
        throw new InvalidGrantError("authorization code was already used")
      }
      throw new InvalidGrantError("invalid or expired authorization code")
    }
    if (rec.clientId !== client.client_id) {
      this.codes.delete(h)
      throw new InvalidGrantError(
        "authorization code was issued to another client"
      )
    }
    if (consume) this.codes.delete(h)
    return rec
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string
  ): Promise<string> {
    return this.takeCode(client, authorizationCode, false).codeChallenge
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    const rec = this.takeCode(client, authorizationCode, true)
    if (redirectUri !== undefined && redirectUri !== rec.redirectUri) {
      throw new InvalidGrantError(
        "redirect_uri does not match the authorization request"
      )
    }
    if (
      resource !== undefined &&
      this.resolveResource(resource) !== rec.resource
    ) {
      throw new InvalidTargetError(
        "resource does not match the authorization request"
      )
    }
    const familyId = randomToken()
    const tokens = this.saveOrUndo(() => {
      this.touch(client.client_id)
      return this.issue(client.client_id, familyId, rec.scopes, rec.resource)
    })
    this.usedCodes.set(sha256Hex(authorizationCode), {
      familyId,
      expiresAt: this.now() + USED_CODE_TTL_MS,
    })
    this.log(`client signed in ${client.client_id}`)
    return tokens
  }

  // --------------------------------------------------------------- tokens ---

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL
  ): Promise<OAuthTokens> {
    try {
      return this.rotate(client, refreshToken, scopes, resource)
    } catch (err) {
      // The messages are this file's own and hold nothing the client sent.
      this.log(`refresh failed for client ${client.client_id}: ${reason(err)}`)
      throw err
    }
  }

  /**
   * Rotate a refresh token. Synchronous, so two requests for the same token
   * run one after the other: the second finds it rotated and, inside the
   * grace window, gets its own pair. Both pairs work until one of them is
   * refreshed, which retires the others. After the window, a token whose
   * successors were never used gets a pair that replaces them.
   */
  private rotate(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes: string[] | undefined,
    resource: URL | undefined
  ): OAuthTokens {
    this.prune()
    const h = sha256Hex(refreshToken)
    let rec = this.state.refreshTokens[h]
    let retried: UsedRefreshRecord | undefined
    let late = false
    if (!rec) {
      const used = this.state.usedRefreshTokens[h]
      if (!used) throw new InvalidGrantError("invalid or expired refresh token")
      rec = this.graceRecord(used)
      if (!rec) {
        this.revokeFamily(used.familyId, "refresh token reused")
        this.saveOrKeep()
        throw new InvalidGrantError(
          "refresh token was already used; sign in again"
        )
      }
      retried = used
      late = !this.inGraceWindow(used)
    }
    if (rec.clientId !== client.client_id) {
      this.revokeFamily(
        rec.familyId,
        "refresh token presented by another client"
      )
      this.saveOrKeep()
      throw new InvalidGrantError("refresh token was issued to another client")
    }
    const asked = scopes && scopes.length > 0 ? scopes : rec.scopes
    if (!asked.every((s) => rec.scopes.includes(s))) {
      throw new InvalidScopeError("requested scope exceeds the original grant")
    }
    // A scope the relay no longer grants (an upstream taken off a gateway)
    // drops out of the grant; a grant left with none ends.
    const granted = asked.filter((s) => this.scopes.includes(s))
    if (granted.length === 0) {
      this.revokeFamily(rec.familyId, "no scope left that this relay serves")
      this.saveOrKeep()
      throw new InvalidGrantError(
        "this grant no longer covers anything this relay serves; sign in again"
      )
    }
    if (
      resource !== undefined &&
      this.resolveResource(resource) !== rec.resource
    ) {
      throw new InvalidTargetError("resource does not match the original grant")
    }

    const { familyId, resource: bound, expiresAt } = rec
    const nowSec = Math.floor(this.now() / 1000)
    const tokens = this.saveOrUndo(() => {
      if (late) {
        // This client never got the earlier pairs, so nobody should hold them:
        // from now on, presenting one of their refresh tokens is reuse.
        this.retire(familyId)
        for (const [k, a] of this.access)
          if (a.issuedFor === h) this.access.delete(k)
      } else if (!retried) {
        // Using one token of a family retires every other live one: the extras a
        // retry left behind, which then count as reuse if anyone presents them.
        this.retire(familyId, h)
        delete this.state.refreshTokens[h]
      }
      const issued = this.issue(client.client_id, familyId, granted, bound, h)
      const successor = sha256Hex(issued.refresh_token ?? "")
      if (retried && late) {
        // The new answer gets a grace window of its own, but no longer cap.
        retried.rotatedAt = nowSec
        retried.successors = [successor]
      } else if (retried) {
        retried.successors?.push(successor)
      } else {
        this.state.usedRefreshTokens[h] = {
          familyId,
          expiresAt,
          rotatedAt: nowSec,
          successors: [successor],
          unansweredUntil: nowSec + UNANSWERED_REFRESH_SEC,
        }
      }
      this.touch(client.client_id)
      return issued
    })
    const repeat = late
      ? " (repeat: the answer before was never used)"
      : retried
        ? " (repeat within the grace window)"
        : ""
    this.log(`refresh ok for client ${client.client_id}${repeat}`)
    return tokens
  }

  /**
   * For a rotated-away token: the grant it may still refresh, or undefined if
   * presenting it is reuse. It may while every refresh token issued in its
   * place is still unused (using one retires it from the live set), and either
   * the grace window is open or no access token issued in its place was used.
   */
  private graceRecord(used: UsedRefreshRecord): RefreshRecord | undefined {
    if (used.rotatedAt === undefined || !used.successors?.length)
      return undefined
    const unanswered =
      used.unansweredUntil !== undefined &&
      Math.floor(this.now() / 1000) <= used.unansweredUntil
    if (!unanswered && !this.inGraceWindow(used)) return undefined
    const live = used.successors.map((s) => this.state.refreshTokens[s])
    return live.every((r) => r !== undefined) ? live[0] : undefined
  }

  private inGraceWindow(used: UsedRefreshRecord): boolean {
    return (
      used.rotatedAt !== undefined &&
      Math.floor(this.now() / 1000) - used.rotatedAt <= REFRESH_GRACE_SEC
    )
  }

  /**
   * An access token was used, so the answer that carried it arrived: from here
   * on the refresh token it was issued for has only its grace window. Saved at
   * once, or a restart would forget it; it happens once per refresh.
   */
  private answered(rec: AccessRecord): void {
    const used =
      rec.issuedFor === undefined
        ? undefined
        : this.state.usedRefreshTokens[rec.issuedFor]
    if (used?.unansweredUntil === undefined) return
    delete used.unansweredUntil
    this.saveOrKeep()
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const rec = this.access.get(sha256Hex(token))
    const nowSec = Math.floor(this.now() / 1000)
    if (!rec || rec.expiresAt <= nowSec || !this.liveClient(rec.clientId)) {
      throw new InvalidTokenError("invalid or expired access token")
    }
    this.touch(rec.clientId)
    this.answered(rec)
    return {
      token,
      clientId: rec.clientId,
      scopes: rec.scopes,
      expiresAt: rec.expiresAt,
      resource: new URL(rec.resource),
    }
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest
  ): Promise<void> {
    const h = sha256Hex(request.token)
    // A rotated token that would still get a new pair is as good as a live one:
    // a client that lost the answer has no other token to revoke with.
    const used = this.state.usedRefreshTokens[h]
    const rec =
      this.access.get(h) ??
      this.state.refreshTokens[h] ??
      (used && this.graceRecord(used))
    const familyId =
      rec?.clientId === client.client_id ? rec.familyId : undefined
    if (familyId) this.revokeFamily(familyId, "client revoked its token")
    // A repeat finds the grant gone here, but may be what gets that saved.
    if ((familyId || this.unsaved) && !this.saveOrKeep()) {
      throw new ServerError(
        "The token is refused from now on, but the relay could not save that. Try again."
      )
    }
  }

  /** A new pair. `issuedFor` is the hash of the refresh token it answers, if any. */
  private issue(
    clientId: string,
    familyId: string,
    scopes: string[],
    resource: string,
    issuedFor?: string
  ): OAuthTokens {
    const nowSec = Math.floor(this.now() / 1000)
    const accessToken = randomToken("tra_")
    const refreshToken = randomToken("trr_")
    this.access.set(sha256Hex(accessToken), {
      clientId,
      familyId,
      scopes,
      resource,
      expiresAt: nowSec + this.opts.accessTokenTtlSec,
      issuedFor,
    })
    this.state.refreshTokens[sha256Hex(refreshToken)] = {
      clientId,
      familyId,
      scopes,
      resource,
      expiresAt: nowSec + this.opts.refreshTokenTtlSec,
    }
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: this.opts.accessTokenTtlSec,
      scope: scopes.join(" "),
      refresh_token: refreshToken,
    }
  }

  /** Move a family's live refresh tokens, but for `keep`, to the used set. */
  private retire(familyId: string, keep?: string): number {
    let retired = 0
    for (const [h, r] of Object.entries(this.state.refreshTokens)) {
      if (r.familyId !== familyId || h === keep) continue
      delete this.state.refreshTokens[h]
      this.state.usedRefreshTokens[h] = { familyId, expiresAt: r.expiresAt }
      retired++
    }
    return retired
  }

  private revokeFamily(familyId: string, reason: string): void {
    const clientId = Object.values(this.state.refreshTokens).find(
      (r) => r.familyId === familyId
    )?.clientId
    const retired = this.retire(familyId)
    for (const [h, r] of this.access)
      if (r.familyId === familyId) this.access.delete(h)
    // Silent when the family was already gone.
    if (retired > 0)
      this.log(`grant revoked for client ${clientId ?? "unknown"}: ${reason}`)
  }

  /** Revoke every token for every client. */
  revokeAll(): void {
    for (const r of Object.values(this.state.refreshTokens))
      this.revokeFamily(r.familyId, "all grants revoked")
    this.access.clear()
    this.saveOrKeep()
  }

  // ---------------------------------------------------------- housekeeping ---

  private prune(): void {
    const now = this.now()
    const nowSec = Math.floor(now / 1000)
    for (const [k, v] of this.pending)
      if (v.expiresAt <= now) this.pending.delete(k)
    for (const [k, v] of this.codes)
      if (v.expiresAt <= now) this.codes.delete(k)
    for (const [k, v] of this.usedCodes)
      if (v.expiresAt <= now) this.usedCodes.delete(k)
    for (const [k, v] of this.access)
      if (v.expiresAt <= nowSec) this.access.delete(k)
    for (const [k, v] of Object.entries(this.state.refreshTokens)) {
      if (v.expiresAt <= nowSec) delete this.state.refreshTokens[k]
    }
    for (const [k, v] of Object.entries(this.state.usedRefreshTokens)) {
      if (v.expiresAt <= nowSec) delete this.state.usedRefreshTokens[k]
    }
    this.failures = this.failures.filter((t) => now - t < LOCKOUT_WINDOW_MS)
  }

  private log(line: string): void {
    const stamped = `${new Date(this.now()).toISOString()} ${line}`
    if (this.opts.log) this.opts.log(stamped)
    else process.stderr.write(`mcp-relay: ${stamped}\n`)
  }

  // -------------------------------------------------------------- saving ---

  /**
   * Make a change that gives a client something, and save it. If it cannot be
   * saved it is undone and the client gets a server error, so nobody holds a
   * token or client id that a restart would forget, and the token or grant it
   * came with still works.
   */
  private saveOrUndo<T>(change: () => T): T {
    const before = {
      state: structuredClone(this.state),
      access: new Map(this.access),
    }
    const result = change()
    try {
      this.save()
    } catch (err) {
      this.state = before.state
      this.access = before.access
      this.log(`state not saved, so the last change was undone: ${reason(err)}`)
      throw new ServerError(
        "The relay could not save this, so nothing was changed. Try again; if it keeps failing, the relay's disk may be full."
      )
    }
    return result
  }

  /**
   * Save a change that only takes something away. It stays in force here if it
   * cannot be saved: undoing a revocation would bring back a token someone
   * may have stolen. The next save, of anything, writes it too.
   */
  private saveOrKeep(): boolean {
    try {
      this.save()
      return true
    } catch (err) {
      this.unsaved = true
      this.log(
        `state not saved; the last change holds until a restart unless a later save succeeds: ${reason(err)}`
      )
      return false
    }
  }

  private save(): void {
    this.opts.store.save(this.state)
    this.unsaved = false
  }
}
