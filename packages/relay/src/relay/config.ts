/**
 * Relay configuration, read from the environment and from credential files.
 *
 * The relay is the internet-facing half of the split deployment (DECISIONS.md
 * D-015, D-016). It runs on a Linux host, or in a container on the Mac.
 * Either way it holds no credential of the app behind it and runs no tool:
 * the app's own MCP server (the agent) dials out to the relay's agent
 * listener, and its secrets stay with it.
 *
 * Every setting below is also read under its older THINGS_RELAY_ name, from
 * when the relay lived in things-mcp-server, so a relay set up then keeps
 * working. Setting both names to different values is refused.
 *
 * Environment:
 *   MCP_RELAY_PUBLIC_URL     https origin Claude reaches, e.g. https://relay.example.com
 *   MCP_RELAY_LISTEN         public listener, default 127.0.0.1:8787 (Caddy or
 *                               Tailscale Funnel in front)
 *   MCP_RELAY_AGENT_LISTEN   agent listener for the Mac, required: the relay's tailnet IP
 *                               on Linux, or @eth0:8788 in the Mac's container
 *   MCP_RELAY_STATE_DIR      where clients and refresh tokens persist; defaults to
 *                               $STATE_DIRECTORY (systemd StateDirectory=)
 *   MCP_RELAY_CREDENTIALS_DIR  directory holding the two hash files; defaults to
 *                               $CREDENTIALS_DIRECTORY (systemd LoadCredential=)
 *   MCP_RELAY_REDIRECT_URIS  comma-separated OAuth redirect URIs that may register
 *   MCP_RELAY_TRUST_PROXY    which proxy may set X-Forwarded-For: "loopback" (default),
 *                               "linklocal", "uniquelocal", IPs or CIDRs, or a hop count
 *                               such as "1" (the container, where Tailscale is one hop out)
 *   MCP_RELAY_ALLOWED_CLIENTS  optional comma-separated IPs or CIDRs; when set, only
 *                               these may reach the relay's machine-facing routes. The
 *                               owner's browser pages (/authorize, /consent) stay open.
 *   MCP_RELAY_SERVICE_NAME   what the relay fronts, as the consent page and errors name
 *                               it; default "MCP server". Each relay on the same Mac sets
 *                               its own, so one's consent page cannot be mistaken for
 *                               another's.
 *   MCP_RELAY_CONSENT_PURPOSE  what the client may do, finishing "wants to ... through
 *                               this relay"; default "use the tools it offers".
 *   MCP_RELAY_SCOPE          the one OAuth scope this relay grants and /mcp requires;
 *                               default "mcp". Each relay sets its own, so its metadata
 *                               and tokens never claim to be another relay's.
 *   MCP_RELAY_UPSTREAMS      optional comma-separated upstream names, e.g. "things,eido".
 *                               When set, the relay is a gateway (gateway.ts): each
 *                               upstream is an agent with its own token, queue and
 *                               OAuth scope (its name), and Claude sees their tools
 *                               merged, each name prefixed "<upstream>__". Not with
 *                               MCP_RELAY_SCOPE.
 *   MCP_RELAY_UPSTREAM_<NAME>_LABEL    what the consent page calls an upstream (NAME
 *                               upper-cased, - as _); default its name
 *   MCP_RELAY_UPSTREAM_<NAME>_PURPOSE  what a client may do with it, for the consent page
 *   MCP_RELAY_UPSTREAM_<NAME>_START_COMMAND  what the owner runs on the Mac to start its
 *                               agent. Only ever shown, in the error a client gets while the
 *                               agent is away; the relay never runs it. No secrets.
 *   MCP_RELAY_START_COMMAND  the same, for a relay with one agent
 *   MCP_RELAY_ON_MAC         "1" when the relay runs on the agents' own Mac (install.sh sets
 *                               it), so errors can say that the Mac is awake
 *
 * A listen address may name a network interface instead of an IP, as
 * "@eth0:8787". The relay binds that interface's first IPv4 address. This is
 * for the container, where the loopback address cannot be published to the
 * host and binding every interface is refused.
 *
 * Credential files (hashes only, never the secrets themselves):
 *   owner-passphrase-hash   output of `mcp-relay hash-passphrase`
 *   agent-token-hash        hex SHA-256 of the agent's token, from the agent's own setup
 *
 * A gateway reads, for each upstream NAME:
 *   agent-token-hash.NAME       that agent's token hash, required; no two may match
 *   owner-passphrase-hash.NAME  optional second passphrase the consent page asks
 *                               for before it grants NAME
 *
 * Neither file may be readable by every user (a hash can be attacked
 * offline) or writable by anyone but its owner (that would let them choose
 * the passphrase).
 */

import { readFileSync, statSync } from "node:fs"
import { BlockList, isIP } from "node:net"
import { networkInterfaces } from "node:os"
import { join } from "node:path"

import { parsePassphraseHash } from "./crypto.js"

export const DEFAULT_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
]

/** The scope a relay grants when MCP_RELAY_SCOPE is unset. */
export const RELAY_SCOPE = "mcp"

export const DEFAULT_SERVICE_NAME = "MCP server"
export const DEFAULT_CONSENT_PURPOSE = "use the tools it offers"

/** The gateway's own tools carry this prefix, so no upstream may have the name. */
export const RELAY_PREFIX = "relay"

/** The prefix settings are read under, and the older one still accepted. */
export const ENV_PREFIX = "MCP_RELAY_"
export const LEGACY_ENV_PREFIX = "THINGS_RELAY_"

export interface ListenAddress {
  host: string
  port: number
}

export interface RelayConfig {
  /** Origin of the relay as Claude sees it; also the OAuth issuer. */
  publicUrl: URL
  /** The protected resource: publicUrl + /mcp. Tokens are bound to it. */
  resourceUrl: URL
  listen: ListenAddress
  agentListen: ListenAddress
  stateDir: string
  redirectUris: string[]
  /** Express "trust proxy" setting; never `true`. */
  trustProxy: TrustProxy
  /** When set, machine-facing public routes accept only these sources. */
  allowedClients: ClientAllowlist | undefined
  /** What the relay fronts, as the consent page, resource metadata and errors name it. */
  serviceName: string
  /** What a client may do, as the consent page says it. */
  consentPurpose: string
  /** The one OAuth scope this relay grants and /mcp requires. */
  scope: string
  ownerPassphraseHash: string
  /** SHA-256 of the Mac's agent token. Empty for a gateway, whose upstreams have their own. */
  agentTokenHash: Buffer
  /** What the owner runs to start a plain relay's agent, for error messages. */
  startCommand?: string
  /** Whether the relay runs on the agents' own Mac. */
  onMac?: boolean
  /** Set when the relay is a gateway: the agents it fronts, each with its own scope. */
  upstreams?: UpstreamConfig[]
  accessTokenTtlSec: number
  refreshTokenTtlSec: number
  requestTimeoutMs: number
  maxClients: number
}

export interface UpstreamConfig {
  /** Also the upstream's OAuth scope and its tools' name prefix. */
  name: string
  /** What the consent page calls it. */
  label: string
  /** What a client may do with it, for the consent page. */
  purpose: string
  /** What the owner runs to start its agent, for error messages. */
  startCommand?: string
  /** SHA-256 of this upstream's agent token. */
  agentTokenHash: Buffer
  /** A second passphrase the owner types before a grant covers this upstream. */
  passphraseHash?: string
}

/** Most upstreams one gateway fronts. */
export const MAX_UPSTREAMS = 8

const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]", ""])

export type InterfaceTable = ReturnType<typeof networkInterfaces>

/** First IPv4 address of a named interface, or an error naming what exists. */
export function interfaceAddress(
  name: string,
  label: string,
  table: InterfaceTable = networkInterfaces()
): string {
  const entries = table[name]
  if (!entries) {
    throw new Error(
      `${label}: no network interface "${name}" (have: ${Object.keys(table).join(", ") || "none"})`
    )
  }
  const v4 = entries.find((e) => e.family === "IPv4")
  if (!v4) throw new Error(`${label}: interface "${name}" has no IPv4 address`)
  return v4.address
}

/**
 * Parse `host:port`, `[v6]:port` or `@interface:port`. Refuses wildcard
 * binds and hostnames.
 */
export function parseListen(
  raw: string,
  label: string,
  table?: InterfaceTable
): ListenAddress {
  const m = /^(?:\[([^\]]+)\]|@([A-Za-z0-9_.-]+)|([^:@]+)):(\d{1,5})$/.exec(
    raw.trim()
  )
  if (!m) throw new Error(`${label}: expected host:port, got "${raw}"`)
  const host =
    m[2] !== undefined
      ? interfaceAddress(m[2], label, table)
      : (m[1] ?? m[3] ?? "").trim()
  const port = Number(m[4])
  if (WILDCARD_HOSTS.has(host)) {
    throw new Error(
      `${label}: refusing to bind every interface (${raw}); name one address`
    )
  }
  if (isIP(host) === 0) {
    throw new Error(`${label}: bind to an IP address, not a hostname (${raw})`)
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${label}: bad port in "${raw}"`)
  }
  return { host, port }
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
  )
}

export function parsePublicUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`MCP_RELAY_PUBLIC_URL is not a URL: "${raw}"`)
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && isLoopbackHost(url.hostname))
  ) {
    throw new Error(
      "MCP_RELAY_PUBLIC_URL must be https (http is allowed for loopback testing only)"
    )
  }
  if (
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error(
      "MCP_RELAY_PUBLIC_URL must be a bare origin, with no path, query or credentials"
    )
  }
  return url
}

export function parseRedirectUris(raw: string | undefined): string[] {
  const list = (raw ?? DEFAULT_REDIRECT_URIS.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  if (list.length === 0) throw new Error("MCP_RELAY_REDIRECT_URIS is empty")
  for (const uri of list) {
    const u = new URL(uri)
    if (
      u.protocol !== "https:" &&
      !(u.protocol === "http:" && isLoopbackHost(u.hostname))
    ) {
      throw new Error(`redirect URI must be https: ${uri}`)
    }
    if (u.hash) throw new Error(`redirect URI must not have a fragment: ${uri}`)
  }
  return list
}

export type TrustProxy = string | number

const TRUST_KEYWORDS = new Set(["loopback", "linklocal", "uniquelocal"])

/**
 * Validate MCP_RELAY_TRUST_PROXY. `true` (trust every hop) is refused: it
 * lets any caller choose the address that rate limits and the allowlist key
 * on. A hop count is allowed from 1 to 3, for a proxy that overwrites the
 * header and sits on a private network, as Tailscale does in the container.
 */
export function parseTrustProxy(raw: string | undefined): TrustProxy {
  const value = (raw ?? "loopback").trim()
  if (/^\d+$/.test(value)) {
    const hops = Number(value)
    if (hops < 1 || hops > 3)
      throw new Error("MCP_RELAY_TRUST_PROXY: a hop count must be 1, 2 or 3")
    return hops
  }
  const parts = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0) throw new Error("MCP_RELAY_TRUST_PROXY is empty")
  for (const part of parts) {
    if (TRUST_KEYWORDS.has(part)) continue
    const [addr, prefix] = part.split("/")
    if (
      addr !== undefined &&
      isIP(addr) !== 0 &&
      (prefix === undefined || /^\d{1,3}$/.test(prefix))
    )
      continue
    throw new Error(
      `MCP_RELAY_TRUST_PROXY: "${part}" is not loopback, linklocal, uniquelocal, an IP, a CIDR or a hop count`
    )
  }
  return parts.join(",")
}

export interface ClientAllowlist {
  /** The entries as configured, for logs. */
  entries: string[]
  allows(address: string | undefined): boolean
}

/** Strip the IPv4-mapped IPv6 prefix Node reports for IPv4 peers on a dual-stack socket. */
export function normalizeAddress(address: string): string {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  return m?.[1] ?? address
}

/** Parse MCP_RELAY_ALLOWED_CLIENTS; undefined or blank means no allowlist. */
export function parseAllowedClients(
  raw: string | undefined
): ClientAllowlist | undefined {
  if (raw === undefined || raw.trim() === "") return undefined
  const list = new BlockList()
  const entries: string[] = []
  for (const part of raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const [addr = "", prefixRaw] = part.split("/")
    const family = isIP(addr)
    if (family === 0)
      throw new Error(
        `MCP_RELAY_ALLOWED_CLIENTS: "${part}" is not an IP or CIDR`
      )
    const type = family === 4 ? "ipv4" : "ipv6"
    if (prefixRaw === undefined) {
      list.addAddress(addr, type)
    } else {
      const prefix = Number(prefixRaw)
      const max = family === 4 ? 32 : 128
      if (!/^\d{1,3}$/.test(prefixRaw) || prefix > max) {
        throw new Error(`MCP_RELAY_ALLOWED_CLIENTS: bad prefix in "${part}"`)
      }
      if (prefix === 0)
        throw new Error(
          `MCP_RELAY_ALLOWED_CLIENTS: "${part}" allows everyone; leave it unset instead`
        )
      list.addSubnet(addr, prefix, type)
    }
    entries.push(part)
  }
  return {
    entries,
    allows(address) {
      if (!address) return false
      const a = normalizeAddress(address)
      const family = isIP(a)
      if (family === 0) return false
      return list.check(a, family === 4 ? "ipv4" : "ipv6")
    },
  }
}

/**
 * A display string from the environment: plain printable text, no markup
 * characters, within a length. The consent page escapes it anyway; this keeps
 * the page readable and refuses a value that looks like an attempt at markup.
 */
function parseDisplayText(
  raw: string | undefined,
  fallback: string,
  name: string,
  max: number
): string {
  if (raw === undefined || raw.trim() === "") return fallback
  const value = raw.trim().replace(/\s+/g, " ")
  if (value.length > max)
    throw new Error(`${name} must be at most ${max} characters`)
  if (!/^[\p{L}\p{N} .,'()\-]+$/u.test(value)) {
    throw new Error(
      `${name} may use letters, digits, spaces and . , ' ( ) - only`
    )
  }
  return value
}

export function parseServiceName(raw: string | undefined): string {
  return parseDisplayText(
    raw,
    DEFAULT_SERVICE_NAME,
    "MCP_RELAY_SERVICE_NAME",
    40
  )
}

export function parseConsentPurpose(raw: string | undefined): string {
  return parseDisplayText(
    raw,
    DEFAULT_CONSENT_PURPOSE,
    "MCP_RELAY_CONSENT_PURPOSE",
    120
  )
}

/**
 * A command errors tell the owner to run. It is shown, never run. The
 * characters are the ones that pass unchanged through a compose env file,
 * which treats quotes, $ and # specially.
 */
export function parseStartCommand(
  raw: string | undefined,
  name: string
): string | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  if (value.length > 200)
    throw new Error(`${name} must be at most 200 characters`)
  if (!/^[A-Za-z0-9 ~/._:=@,;&+-]+$/.test(value)) {
    throw new Error(
      `${name} may use letters, digits, spaces and ~ / . _ : = @ , ; & + - only; put anything longer in a script`
    )
  }
  return value
}

export function parseOnMac(raw: string | undefined): boolean {
  const value = (raw ?? "").trim()
  if (value !== "" && value !== "0" && value !== "1")
    throw new Error('MCP_RELAY_ON_MAC must be "1" or "0"')
  return value === "1"
}

/**
 * The relay's OAuth scope: one RFC 6749 scope token, kept to a plain name so it
 * reads cleanly in metadata and on a client's consent screen.
 */
export function parseScope(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === "") return RELAY_SCOPE
  const value = raw.trim()
  if (!/^[a-z][a-z0-9_.:-]{0,39}$/.test(value)) {
    throw new Error(
      "MCP_RELAY_SCOPE must be 1-40 characters: a lowercase letter, then a-z, 0-9, _ . : -"
    )
  }
  return value
}

/**
 * An upstream's name: lowercase letters and digits, words joined by single
 * hyphens. No underscore, so "<name>__<tool>" always splits at the first "__".
 */
export function parseUpstreamName(raw: string): string {
  const name = raw.trim()
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name) || name.length > 20) {
    throw new Error(
      `MCP_RELAY_UPSTREAMS: "${raw}" is not an upstream name (a lowercase letter, then a-z, 0-9 and single hyphens, 20 at most)`
    )
  }
  if (name === RELAY_PREFIX) {
    throw new Error(
      `MCP_RELAY_UPSTREAMS: "${RELAY_PREFIX}" is the prefix of the relay's own tools; choose another name`
    )
  }
  return name
}

export function parseUpstreamNames(
  raw: string | undefined
): string[] | undefined {
  if (raw === undefined || raw.trim() === "") return undefined
  const names = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(parseUpstreamName)
  if (names.length === 0) return undefined
  if (new Set(names).size !== names.length)
    throw new Error("MCP_RELAY_UPSTREAMS names an upstream twice")
  if (names.length > MAX_UPSTREAMS)
    throw new Error(`MCP_RELAY_UPSTREAMS: at most ${MAX_UPSTREAMS} upstreams`)
  return names
}

/** The environment variable that holds one of an upstream's settings. */
export function upstreamSettingName(
  name: string,
  setting: "LABEL" | "PURPOSE" | "START_COMMAND"
): string {
  return `${ENV_PREFIX}UPSTREAM_${name.toUpperCase().replace(/-/g, "_")}_${setting}`
}

function readOptionalCredential(dir: string, name: string): string | undefined {
  try {
    statSync(join(dir, name))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw err
  }
  return readCredential(dir, name)
}

/** Each upstream's settings and credentials. Two upstreams may not share an agent token. */
export function loadUpstreams(
  names: string[],
  env: NodeJS.ProcessEnv,
  credDir: string
): UpstreamConfig[] {
  const upstreams = names.map((name): UpstreamConfig => {
    const labelVar = upstreamSettingName(name, "LABEL")
    const purposeVar = upstreamSettingName(name, "PURPOSE")
    const passphraseRaw = readOptionalCredential(
      credDir,
      `owner-passphrase-hash.${name}`
    )?.trim()
    if (passphraseRaw !== undefined) parsePassphraseHash(passphraseRaw)
    const startVar = upstreamSettingName(name, "START_COMMAND")
    const startCommand = parseStartCommand(env[startVar], startVar)
    return {
      name,
      label: parseDisplayText(env[labelVar], name, labelVar, 40),
      purpose: parseDisplayText(
        env[purposeVar],
        DEFAULT_CONSENT_PURPOSE,
        purposeVar,
        120
      ),
      agentTokenHash: parseAgentTokenHash(
        readCredential(credDir, `agent-token-hash.${name}`)
      ),
      ...(startCommand ? { startCommand } : {}),
      ...(passphraseRaw ? { passphraseHash: passphraseRaw } : {}),
    }
  })
  for (let i = 0; i < upstreams.length; i++) {
    for (let j = i + 1; j < upstreams.length; j++) {
      if (upstreams[i]!.agentTokenHash.equals(upstreams[j]!.agentTokenHash)) {
        throw new Error(
          `upstreams ${upstreams[i]!.name} and ${upstreams[j]!.name} have the same agent token; give each agent its own`
        )
      }
    }
  }
  return upstreams
}

export function parseAgentTokenHash(raw: string): Buffer {
  const hex = raw.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error(
      "agent-token-hash must be 64 hex characters (a SHA-256 digest)"
    )
  }
  return Buffer.from(hex, "hex")
}

/**
 * Refuse a path that every user can read, or that anyone but its owner can
 * write. Group read is allowed: systemd may grant the service its credentials
 * through the group bits, and on the Mac the group is the relay's own.
 * Skipped on Windows, which has no POSIX modes.
 */
export function assertOwnerOnly(
  path: string,
  what: string,
  platform: NodeJS.Platform = process.platform
): void {
  if (platform === "win32") return
  const mode = statSync(path).mode & 0o777
  if ((mode & 0o026) !== 0) {
    throw new Error(
      `${what} ${path} is open to other users (mode ${mode.toString(8).padStart(3, "0")}); ` +
        "make it private (chmod 600 for a file, 700 for a directory)"
    )
  }
}

function readCredential(dir: string, name: string): string {
  const path = join(dir, name)
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch (err) {
    throw new Error(
      `cannot read credential "${name}" from ${dir}: ${err instanceof Error ? err.message : String(err)}`
    )
  }
  assertOwnerOnly(path, `credential "${name}"`)
  return raw
}

/**
 * The environment with every THINGS_RELAY_ setting copied to its MCP_RELAY_
 * name, so the rest of the loader reads one name. Two different values for
 * the same setting are refused rather than guessed between.
 */
export function relayEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env }
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(LEGACY_ENV_PREFIX) || value === undefined) continue
    const name = ENV_PREFIX + key.slice(LEGACY_ENV_PREFIX.length)
    const current = env[name]
    if (current === undefined) {
      out[name] = value
    } else if (current !== value) {
      throw new Error(
        `${name} and ${key} are both set, to different values; keep ${name} only`
      )
    }
  }
  return out
}

export function loadRelayConfig(
  rawEnv: NodeJS.ProcessEnv = process.env
): RelayConfig {
  const env = relayEnv(rawEnv)
  const publicRaw = env.MCP_RELAY_PUBLIC_URL
  if (!publicRaw) throw new Error("MCP_RELAY_PUBLIC_URL is required")
  const publicUrl = parsePublicUrl(publicRaw)

  const agentRaw = env.MCP_RELAY_AGENT_LISTEN
  if (!agentRaw) {
    throw new Error(
      "MCP_RELAY_AGENT_LISTEN is required (the relay's tailnet address, e.g. 100.x.y.z:8788, " +
        "or 127.0.0.1:8788 when the relay runs on the Mac)"
    )
  }

  const stateDir = env.MCP_RELAY_STATE_DIR ?? env.STATE_DIRECTORY?.split(":")[0]
  if (!stateDir)
    throw new Error(
      "MCP_RELAY_STATE_DIR (or systemd StateDirectory=) is required"
    )

  const credDir = env.MCP_RELAY_CREDENTIALS_DIR ?? env.CREDENTIALS_DIRECTORY
  if (!credDir) {
    throw new Error(
      "MCP_RELAY_CREDENTIALS_DIR (or systemd LoadCredential=) is required"
    )
  }
  const ownerPassphraseHash = readCredential(
    credDir,
    "owner-passphrase-hash"
  ).trim()
  parsePassphraseHash(ownerPassphraseHash)

  const upstreamNames = parseUpstreamNames(env.MCP_RELAY_UPSTREAMS)
  if (
    upstreamNames &&
    env.MCP_RELAY_SCOPE !== undefined &&
    env.MCP_RELAY_SCOPE.trim() !== ""
  ) {
    throw new Error(
      "MCP_RELAY_SCOPE does not apply to a gateway: each upstream's name is its scope; unset it"
    )
  }
  const upstreams = upstreamNames
    ? loadUpstreams(upstreamNames, env, credDir)
    : undefined
  const agentTokenHash = upstreams
    ? Buffer.alloc(0)
    : parseAgentTokenHash(readCredential(credDir, "agent-token-hash"))
  const startCommand = parseStartCommand(
    env.MCP_RELAY_START_COMMAND,
    "MCP_RELAY_START_COMMAND"
  )

  return {
    publicUrl,
    resourceUrl: new URL("/mcp", publicUrl),
    listen: parseListen(
      env.MCP_RELAY_LISTEN ?? "127.0.0.1:8787",
      "MCP_RELAY_LISTEN"
    ),
    agentListen: parseListen(agentRaw, "MCP_RELAY_AGENT_LISTEN"),
    stateDir,
    redirectUris: parseRedirectUris(env.MCP_RELAY_REDIRECT_URIS),
    trustProxy: parseTrustProxy(env.MCP_RELAY_TRUST_PROXY),
    allowedClients: parseAllowedClients(env.MCP_RELAY_ALLOWED_CLIENTS),
    serviceName: parseServiceName(env.MCP_RELAY_SERVICE_NAME),
    consentPurpose: parseConsentPurpose(env.MCP_RELAY_CONSENT_PURPOSE),
    scope: parseScope(env.MCP_RELAY_SCOPE),
    ownerPassphraseHash,
    agentTokenHash,
    ...(startCommand ? { startCommand } : {}),
    onMac: parseOnMac(env.MCP_RELAY_ON_MAC),
    ...(upstreams ? { upstreams } : {}),
    accessTokenTtlSec: 60 * 60,
    refreshTokenTtlSec: 30 * 24 * 60 * 60,
    requestTimeoutMs: 60_000,
    maxClients: 20,
  }
}
