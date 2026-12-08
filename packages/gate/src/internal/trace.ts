import { AsyncLocalStorage } from "node:async_hooks"

// The trace id of the request being handled (#1162), carried through every await of that request
// so each log line it causes names it without passing it down by hand.
const current = new AsyncLocalStorage<string>()

/** Runs `fn` with `trace` as the current request's trace id. */
export function withTrace<T>(trace: string, fn: () => T): T {
  return current.run(trace, fn)
}

/** The current request's trace id, or null outside a request. */
export function currentTrace(): string | null {
  return current.getStore() ?? null
}
