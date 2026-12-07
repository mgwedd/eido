// Shared rules for calls to Google's REST APIs (Gmail, Drive), used by the egress proxy's reads and
// by the gate's Gmail writes, so the connectors do not each carry their own copy (#1142, ADR 0014).

/** The longest `Retry-After` the gate honours. A larger value is capped, so no header parks a connector. */
export const MAX_RETRY_AFTER_MS = 3_600_000

/** The longest the gate waits inline before it retries a write. Longer waits fail the write instead. */
export const MAX_INLINE_WAIT_MS = 30_000

/** Rate-limited writes are retried at most this many times (4 calls in all). */
export const MAX_WRITE_RETRIES = 3

const BASE_DELAY_MS = 1_000

/** The reasons Google gives for a rate limit that arrives as a 403 rather than a 429. */
const RATE_LIMIT_REASONS: ReadonlySet<string> = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "dailyLimitExceeded",
  "sharingRateLimitExceeded",
])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * `Retry-After` as milliseconds, from delta-seconds or an HTTP date, capped at
 * `MAX_RETRY_AFTER_MS`. A missing, malformed or past value is undefined.
 */
export function parseRetryAfter(
  value: string | null,
  now: number
): number | undefined {
  if (value === null) return undefined
  const text = value.trim()
  const ms = /^\d{1,9}$/.test(text)
    ? Number(text) * 1000
    : Date.parse(text) - now
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  return Math.min(ms, MAX_RETRY_AFTER_MS)
}

/**
 * True for a 429, and for a 403 whose Google error body names a rate-limit reason. Any other 403
 * (a missing scope, a file that is not shared) is not a rate limit.
 */
export function isRateLimited(status: number, body: Buffer | string): boolean {
  if (status === 429) return true
  if (status !== 403) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(typeof body === "string" ? body : body.toString("utf8"))
  } catch {
    return false
  }
  if (!isRecord(parsed) || !isRecord(parsed["error"])) return false
  const errors = parsed["error"]["errors"]
  return (
    Array.isArray(errors) &&
    errors.some(
      (entry: unknown) =>
        isRecord(entry) &&
        typeof entry["reason"] === "string" &&
        RATE_LIMIT_REASONS.has(entry["reason"])
    )
  )
}

/**
 * The wait before retry number `attempt` (1 for the first retry): exponential from one second with
 * half of it jittered, never below `Retry-After` and never above `MAX_RETRY_AFTER_MS`.
 */
export function retryDelayMs(
  attempt: number,
  retryAfterMs: number | undefined,
  random: () => number
): number {
  const ceiling = Math.min(
    MAX_INLINE_WAIT_MS,
    BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1)
  )
  const draw = random()
  const jitter = Number.isFinite(draw) ? Math.min(1, Math.max(0, draw)) : 0
  const exponential = Math.floor(ceiling / 2 + (ceiling / 2) * jitter)
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(exponential, retryAfterMs ?? 0))
}
