import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto"
import type { PeerCertificate } from "node:tls"
import { ImapFlow } from "imapflow"
import type { ImapFlowOptions } from "imapflow"
import type { SMTPTransportOptions } from "nodemailer/lib/smtp-transport"
import type { Vault, VaultKey } from "../vault/vault"
import { PROTON_CONNECTOR } from "./config"
import type { BridgeConfig } from "./config"
import {
  BridgeError,
  certificateChanged,
  field,
  imapError,
  notOpened,
} from "./errors"

// How the gate opens a session with Proton Bridge: the TLS pin, the password from the vault and
// one login per IMAP session. The mail adapter (bridge.ts) and the sorter (sorter.ts) share it.

/** The vault entry holding the Bridge password. Read only when a connection opens. */
export const BRIDGE_PASSWORD_KEY: VaultKey = {
  connector: PROTON_CONNECTOR,
  kind: "password",
  client: "none",
}

/** One message larger than this is skipped, not returned (Proton caps a message at 25 MB). */
export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024
const TIMEOUT_MS = 10_000

// A password hash with real work (scrypt) and a per-process salt, so the remembered value is no
// shortcut to the password. It is only computed after Bridge refused a login.
// Asynchronous, so the hash never blocks the event loop.
const SALT = randomBytes(16)
const passwordHash = (secret: string) =>
  new Promise<Buffer>((resolve, reject) => {
    scrypt(secret, SALT, 32, (error, key) => {
      if (error === null) resolve(key)
      else reject(error)
    })
  })

function bridgeTlsOptions(config: BridgeConfig) {
  if (config.tls === "none") return undefined
  if (
    config.certificatePem === undefined ||
    config.certificateSha256 === undefined
  ) {
    throw new Error("Bridge TLS needs a pinned certificate")
  }
  const expected = config.certificateSha256
  return {
    ca: config.certificatePem,
    rejectUnauthorized: true,
    checkServerIdentity: (
      _host: string,
      cert: PeerCertificate
    ): Error | undefined => {
      const actual =
        cert.raw === undefined
          ? undefined
          : createHash("sha256").update(cert.raw).digest("hex")
      if (actual === expected) return undefined
      return Object.assign(
        new Error("Bridge certificate fingerprint mismatch"),
        {
          code: "ERR_BRIDGE_CERT_MISMATCH",
        }
      )
    },
  }
}

export function imapOptions(
  config: BridgeConfig,
  password: string
): ImapFlowOptions {
  return {
    host: config.host,
    port: config.imapPort,
    secure: config.tls === "tls",
    // true requires STARTTLS, false never sends it.
    doSTARTTLS: config.tls === "starttls",
    tls: bridgeTlsOptions(config),
    auth: { user: config.username, pass: password },
    logger: false,
    emitLogs: false,
    disableAutoIdle: true,
    disableCompression: true,
    qresync: false,
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: 6 * TIMEOUT_MS,
    maxLiteralSize: MAX_MESSAGE_BYTES + 1024 * 1024,
  }
}

export function smtpOptions(
  config: BridgeConfig,
  password: string
): SMTPTransportOptions {
  return {
    host: config.host,
    port: config.smtpPort,
    secure: config.tls === "tls",
    requireTLS: config.tls === "starttls",
    ignoreTLS: config.tls === "none",
    tls: bridgeTlsOptions(config),
    auth: { user: config.username, pass: password },
    // The EHLO name; the default would send this machine's hostname.
    name: "localhost",
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: 6 * TIMEOUT_MS,
  }
}

export type SessionWatch = {
  /** Gets the client before it connects, for a caller that may have to end the session early. */
  opened(client: ImapFlow): void
  /**
   * Gets the error behind each `false` that imapflow answers for a failed COPY, MOVE or STORE; it
   * tells it to its logger and nobody else.
   */
  failed(client: ImapFlow, error: unknown): void
}

const quiet = () => undefined

/** A logger that hands on the error of each warning and drops the rest. */
const warnings = (failed: (error: unknown) => void) => ({
  // Without this imapflow writes out every command and answer, for nobody to read.
  isLevelEnabled: (level: string) => level === "warn",
  debug: quiet,
  info: quiet,
  warn: (entry: unknown) => failed(field(entry, "err")),
  error: quiet,
  fatal: quiet,
})

export type BridgeSessions = {
  /** The Bridge password, or `auth_failed` when there is none or Bridge refused this one before. */
  password: () => Promise<string>
  /** Keeps a refused password in mind, and returns the error to throw. */
  remember: (error: BridgeError, secret: string) => Promise<BridgeError>
  /** Opens one IMAP session, runs `work` and logs out. */
  withImap: <T>(
    work: (client: ImapFlow) => Promise<T>,
    watch?: SessionWatch
  ) => Promise<T>
}

export function createBridgeSessions({
  config,
  vault,
  onCertificate,
}: {
  config: BridgeConfig
  vault: Vault
  /** Told at each connection whether Bridge still shows the pinned certificate. */
  onCertificate?: ((trusted: boolean) => void) | undefined
}): BridgeSessions {
  // A password Bridge refused is remembered by its hash, so the next call fails at once
  // instead of logging in again with it: no retry loop. A new password in the vault clears it.
  let refused: Buffer | undefined

  async function password(): Promise<string> {
    const secret = await vault.get(BRIDGE_PASSWORD_KEY)
    if (secret === undefined || secret === "") {
      throw new BridgeError("auth_failed", "no Bridge password in the vault")
    }
    if (
      refused !== undefined &&
      timingSafeEqual(await passwordHash(secret), refused)
    ) {
      throw new BridgeError(
        "auth_failed",
        "Bridge refused this password; set a new one in the vault"
      )
    }
    return secret
  }

  async function remember(
    error: BridgeError,
    secret: string
  ): Promise<BridgeError> {
    if (error.code === "auth_failed") refused = await passwordHash(secret)
    return error
  }

  async function withImap<T>(
    work: (client: ImapFlow) => Promise<T>,
    watch?: SessionWatch
  ): Promise<T> {
    const secret = await password()
    const client: ImapFlow = new ImapFlow({
      ...imapOptions(config, secret),
      ...(watch === undefined
        ? {}
        : { logger: warnings((error) => watch.failed(client, error)) }),
    })
    // Without a listener a socket error event would crash the gate.
    client.on("error", () => undefined)
    watch?.opened(client)
    try {
      await client.connect()
      onCertificate?.(true)
    } catch (error) {
      client.close()
      onCertificate?.(!certificateChanged(error))
      throw await remember(notOpened(imapError(error)), secret)
    }
    try {
      return await work(client)
    } catch (error) {
      throw imapError(error)
    } finally {
      // LOGOUT ends the session; unlike CLOSE it never expunges.
      await client.logout().catch(() => client.close())
    }
  }

  return { password, remember, withImap }
}
