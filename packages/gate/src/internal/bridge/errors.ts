// How Bridge failures reach the gate's callers (#195). Core reads `code` (handshake_failed,
// auth_failed) and backs off; nothing else from the library error is passed on, since its
// message can quote the server's response. `busy` is the gate's own refusal when mail reads are
// at their limit (#219); core waits before asking again.

export type BridgeErrorCode =
  | "handshake_failed"
  | "auth_failed"
  | "not_found"
  | "unsupported"
  | "bridge_error"
  | "busy"

export class BridgeError extends Error {
  override readonly name = "BridgeError"
  readonly code: BridgeErrorCode
  // Plain field, not a parameter property: Node runs this file with type stripping only.
  constructor(code: BridgeErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

/** A connection to Bridge that never came up: no command and no message went over it. */
export class BridgeNotOpenedError extends BridgeError {}

/** `error` as one that kept a connection from opening, unless Bridge answered in another way. */
export function notOpened(error: BridgeError): BridgeError {
  return error.code === "handshake_failed"
    ? new BridgeNotOpenedError(error.code, error.message)
    : error
}

function field(error: unknown, name: string): unknown {
  if (typeof error !== "object" || error === null) return undefined
  const value: unknown = Reflect.get(error, name)
  return value
}

// Node socket codes and imapflow's own codes for "could not open a session".
const IMAP_HANDSHAKE = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "ETIMEDOUT",
  "NoConnection",
  "EConnectionClosed",
  "ClosedAfterConnectText",
  "ClosedAfterConnectTLS",
  "CONNECT_TIMEOUT",
  "GREETING_TIMEOUT",
  "UPGRADE_TIMEOUT",
  "STARTTLS_INJECTION",
  "ERR_BRIDGE_CERT_MISMATCH",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
])

const CERTIFICATE = new Set([
  "ERR_BRIDGE_CERT_MISMATCH",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
])

/** Whether Bridge answered with a certificate other than the pinned one, as after a reinstall. */
export function certificateChanged(error: unknown): boolean {
  const code = field(error, "code")
  return typeof code === "string" && CERTIFICATE.has(code)
}

/** Maps an imapflow (or socket) error to a BridgeError; a BridgeError passes through. */
export function imapError(error: unknown): BridgeError {
  if (error instanceof BridgeError) return error
  if (field(error, "authenticationFailed") === true) {
    return new BridgeError(
      "auth_failed",
      "Bridge refused the username or password"
    )
  }
  const code = field(error, "code")
  if (
    field(error, "tlsFailed") === true ||
    (typeof code === "string" && IMAP_HANDSHAKE.has(code))
  ) {
    return new BridgeError(
      "handshake_failed",
      "Bridge IMAP could not be reached"
    )
  }
  return new BridgeError("bridge_error", "Bridge IMAP refused the request")
}

const SMTP_HANDSHAKE = new Set([
  "ECONNECTION",
  "ESOCKET",
  "ETIMEDOUT",
  "ETLS",
  "EDNS",
  "ECONNREFUSED",
])

/** Whether the SMTP server answered with its own refusal, so the message was not taken. */
export function smtpRefused(error: unknown): boolean {
  const code = field(error, "responseCode")
  return typeof code === "number" && code >= 400
}

/** Maps a nodemailer error to a BridgeError; a BridgeError passes through. */
export function smtpError(error: unknown): BridgeError {
  if (error instanceof BridgeError) return error
  const code = field(error, "code")
  if (code === "EAUTH" || code === "ENOAUTH") {
    return new BridgeError(
      "auth_failed",
      "Bridge refused the username or password"
    )
  }
  if (typeof code === "string" && SMTP_HANDSHAKE.has(code)) {
    return new BridgeError(
      "handshake_failed",
      "Bridge SMTP could not be reached"
    )
  }
  return new BridgeError("bridge_error", "Bridge SMTP refused the message")
}
