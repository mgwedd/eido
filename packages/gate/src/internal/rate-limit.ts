/** One fixed window of attempts for a key. */
export type RateWindow = { start: number; count: number }

/** Per-key windows; the caller owns the map, so the limiter itself holds no state. */
export type RateState = Map<string, RateWindow>

/**
 * A fixed-window attempt limiter. Counts this attempt for `key` at `nowMs` and answers whether it
 * is allowed: at most `limit` attempts in each `windowMs` window. Windows that have ended are
 * dropped on the way, so the map stays as small as the number of live keys.
 */
export function allowAttempt(
  state: RateState,
  key: string,
  nowMs: number,
  limit: number,
  windowMs: number
): boolean {
  for (const [other, window] of state) {
    if (nowMs - window.start >= windowMs) state.delete(other)
  }
  const window = state.get(key)
  if (window === undefined) {
    state.set(key, { start: nowMs, count: 1 })
    return true
  }
  window.count += 1
  return window.count <= limit
}

/** How many more attempts `allowAttempt` would allow for `key` at `nowMs`. Counts none. */
export function attemptsLeft(
  state: RateState,
  key: string,
  nowMs: number,
  limit: number,
  windowMs: number
): number {
  const window = state.get(key)
  return window === undefined || nowMs - window.start >= windowMs
    ? limit
    : Math.max(0, limit - window.count)
}

/** Takes back the attempt `allowAttempt` last counted for `key`, as if it had not been made. */
export function refundAttempt(state: RateState, key: string): void {
  const window = state.get(key)
  if (window !== undefined && window.count > 0) window.count -= 1
}
