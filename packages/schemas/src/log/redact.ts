/**
 * The deny-list redactor every log record passes through (#1162), once, where it is written, and
 * again where the dev panel reads or copies it. Two layers: a field whose name is on the deny
 * list loses its value, and every string value goes through `redactText`, which replaces anything
 * shaped like a secret or an address. It has no Node imports: the web app's client code loads it.
 */

/** Longest text kept from one value; the rest is cut. */
export const MAX_TEXT = 400

/** What a denied value is replaced with. */
export const REDACTED = "[redacted]"

/** Field names whose value never reaches a log: credentials and content. */
export const DENIED_FIELDS = [
  "token",
  "secret",
  "authorization",
  "cookie",
  "password",
  "key",
  "code",
  "state",
  "body",
  "text",
  "snippet",
  "subject",
  "content",
] as const

/**
 * Credential words that deny a compound name too, as its last word (`accessToken`, `api_key`,
 * `clientSecret`). Content words and `code`/`state` deny the exact name only, so `errorCode` and
 * `healthState` stay readable.
 */
const DENIED_SUFFIXES: ReadonlySet<string> = new Set([
  "token",
  "secret",
  "authorization",
  "cookie",
  "password",
  "key",
])

const DENIED: ReadonlySet<string> = new Set(DENIED_FIELDS)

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

/** The words of a field name: camelCase, snake_case, kebab-case and dotted names split, lowercased. */
function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_.\-]+/)
    .filter((word) => word !== "")
    .map((word) => word.toLowerCase())
}

/** Whether a field of this name must lose its value. */
export function isDeniedField(name: string): boolean {
  const lower = name.toLowerCase()
  if (DENIED.has(lower)) return true
  const last = words(name).at(-1)
  return last !== undefined && DENIED_SUFFIXES.has(last)
}

/** A primitive a log field may hold. */
export type LogValue = string | number | boolean | null

/** One record's flat fields: primitives only, so an object (a message, a mail) cannot be passed in. */
export type LogFields = Readonly<Record<string, LogValue>>

/**
 * One field's value after redaction: a denied name, an object or a function becomes `[redacted]`,
 * a string goes through `redactText`, a number that is not finite becomes null.
 */
export function redactValue(name: string, value: unknown): LogValue {
  if (isDeniedField(name)) return REDACTED
  if (value === null || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "string") return redactText(value)
  return REDACTED
}

/** Every field redacted by `redactValue`; `undefined` values are dropped. */
export function redactFields(
  fields: Readonly<Record<string, unknown>>
): Record<string, LogValue> {
  const out: Record<string, LogValue> = {}
  for (const [name, value] of Object.entries(fields))
    if (value !== undefined) out[name] = redactValue(name, value)
  return out
}
