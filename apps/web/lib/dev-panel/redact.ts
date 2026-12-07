/**
 * Redaction for the dev troubleshooting panel. Everything a log line says passes through
 * here before it leaves the web server: structured lines through a field allowlist, free text
 * through `redactText`, which replaces anything shaped like a secret or an address.
 */

/** Longest text kept from one line; the rest is cut. */
export const MAX_TEXT = 400

const REDACTED = "[redacted]"

/** Keys whose value is a secret wherever they appear as `key=value` or `key: value`. */
const SECRET_KEYS =
  "authorization|proxy-authorization|cookie|set-cookie|password|passwd|passphrase|secret|client_secret|token|access_token|refresh_token|id_token|api_key|apikey|api-key|code|state|session|signature|assertion|challenge|nonce|credential|private_key|key"

const RULES: readonly [RegExp, string | ((match: string) => string)][] = [
  // PEM blocks: private keys, certificates.
  [/-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g, "[redacted-key]"],
  // JWTs and other dot-joined base64url tokens.
  [/\beyJ[\w-]*\.[\w-]+(?:\.[\w-]*)?/g, "[redacted-token]"],
  // Authorization schemes.
  [/\b(Bearer|Basic|Token)\s+[^\s"',;]+/gi, "$1 [redacted]"],
  // URLs: keep scheme, host and path; drop user info, query and fragment.
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi, (match) => urlWithoutQuery(match)],
  // Email addresses.
  [
    /[^\s@<>"'`(),;:[\]]+@[^\s@<>"'`(),;:[\]]+\.[a-z]{2,}\b/gi,
    "[redacted-email]",
  ],
  // key=value and "key": "value" pairs whose key names a secret.
  [
    new RegExp(
      `(["']?\\b(?:${SECRET_KEYS})\\b["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;&}]+)`,
      "gi"
    ),
    `$1${REDACTED}`,
  ],
  // A path's query string.
  [/(\/[^\s?"'<>`]*)\?[^\s"'<>`]*/g, "$1"],
  // Long base64 runs, with or without slashes.
  [
    /[A-Za-z0-9+/]{40,}={0,2}/g,
    (match) => (looksRandom(match) ? REDACTED : match),
  ],
  // Long token-shaped runs: hex digests, API keys, session ids.
  [
    /[A-Za-z0-9_\-+=.]{24,}/g,
    (match) => (looksRandom(match) ? REDACTED : match),
  ],
]

/** A run with both letters and digits, and no dot-separated words (a file name or version). */
function looksRandom(run: string): boolean {
  if (!/[0-9]/.test(run) || !/[A-Za-z]/.test(run)) return false
  if (/^[0-9a-f]{24,}$/i.test(run)) return true
  const digits = run.replace(/[^0-9]/g, "").length
  return digits >= 4 || /[A-Z]/.test(run) || run.length >= 32
}

function urlWithoutQuery(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}${url.pathname}`
  } catch {
    return "[redacted-url]"
  }
}

/** Free text with every secret- or address-shaped part replaced, control characters dropped, cut to `MAX_TEXT`. */
export function redactText(text: string): string {
  let out = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
  for (const [pattern, replacement] of RULES)
    out =
      typeof replacement === "string"
        ? out.replace(pattern, replacement)
        : out.replace(pattern, replacement)
  out = out.trim()
  return out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT)}…` : out
}

/** A request path with its query and fragment dropped and each segment redacted. */
export function redactPath(path: string): string {
  const bare = path.split(/[?#]/, 1)[0] ?? ""
  return redactText(bare)
}

/** An identifier-shaped value (an event name, an error class, a refusal code); anything else is dropped. */
export function identifier(value: unknown): string | null {
  return typeof value === "string" &&
    /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(value)
    ? value
    : null
}
