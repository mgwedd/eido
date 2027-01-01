// How Bridge failures reach the gate's callers (#195). Core reads `code` (handshake_failed,
// auth_failed) and backs off; nothing else from the library error is passed on, since its
// message can quote the server's response. `busy` is the gate's own refusal when mail reads are
// at their limit (#219); core waits before asking again.

export type BridgeErrorCode =
  | "handshake_failed"
  | "auth_failed"
  | "not_found"
  | "id_shared"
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

export function field(error: unknown, name: string): unknown {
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

// Bridge puts why into the text of a NO: its own words, or what Proton's API answered, which ends in
// "(Code=2501, Status=422)". A NO because Proton could not be reached looks the same otherwise, and
// must not count as an answer about the messages. None of this text is passed on or logged.
const OWN_REFUSAL =
  /no such (?:mailbox|message)|operation not allowed|already exists|invalid mailbox name|cannot have children|failed to (?:un)?label messages/i
const NO_ANSWER =
  /network error while communicating|received no response|context (?:canceled|deadline exceeded)|dial tcp|no such host/i
const API_ANSWER = /\(Code=(\d+), Status=(\d+)\)/
/** Signed out, too slow, too many requests. */
const PASSING_STATUS = new Set([401, 408, 429])
/** Proton wants another Bridge version, or a human check: it says so of any request. */
const PASSING_CODE = new Set([5001, 5003, 9001, 12087])

/**
 * What Bridge's answer to a failed command says: `refused` when it is about what was asked, so
 * asking again brings the same; `passing` when Proton could not be asked or Bridge does not say
 * why; undefined when Bridge gave no answer at all (the connection broke).
 */
export function imapAnswer(error: unknown): "refused" | "passing" | undefined {
  const status = field(error, "responseStatus")
  if (status === "BAD") return "refused"
  if (status !== "NO") return undefined
  const said = field(error, "responseText")
  const text = typeof said === "string" ? said : ""
  if (NO_ANSWER.test(text)) return "passing"
  if (OWN_REFUSAL.test(text)) return "refused"
  const api = API_ANSWER.exec(text)
  const http = Number(api?.[2])
  return http >= 400 &&
    http < 500 &&
    !PASSING_STATUS.has(http) &&
    !PASSING_CODE.has(Number(api?.[1]))
    ? "refused"
    : "passing"
}

/** Whether Bridge has a message it cannot open, and not merely no way to reach Proton for it. */
export function cannotOpen(error: unknown): boolean {
  const said = field(error, "responseText")
  const text = typeof said === "string" ? said : ""
  const http = Number(API_ANSWER.exec(text)?.[2])
  return (
    imapAnswer(error) !== undefined &&
    !NO_ANSWER.test(text) &&
    !PASSING_STATUS.has(http) &&
    !(http >= 500)
  )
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
