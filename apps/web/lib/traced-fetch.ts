import { newTraceId, TRACE_HEADER } from "@eido/schemas"
import { watchBackend } from "@/lib/backends"

/** How long a read waits for an answer. A Mac that is asleep takes the request and says nothing. */
export const READ_LIMIT_MS = 20_000

/**
 * A signal that gives up after `limitMs`, and `answered`, which ends that once the answer starts: a
 * long body is never cut. It gives up with what `fetch` throws when there is no network, so every
 * caller says that eido could not be reached.
 */
function withLimit(limitMs: number, callers: AbortSignal[]) {
  const limit = new AbortController()
  const timer = setTimeout(
    () => limit.abort(new TypeError("no answer in time")),
    limitMs
  )
  return {
    signal: AbortSignal.any([limit.signal, ...callers]),
    answered: () => clearTimeout(timer),
  }
}

/**
 * The one `fetch` the web app uses (issue 1194, lint rule `no-restricted-globals` in
 * eslint.config.js). It sends a new trace id in `TRACE_HEADER` with every request, so one user
 * action reads as one trace across web, core and gate in the JSONL logs (issue 1162). The id is
 * random per request and never derived from user content. A `TRACE_HEADER` the caller set is
 * replaced.
 *
 * How each request to core or the gate went is reported to `lib/backends.ts`, which is how the app
 * notices that one of them is down without asking either while all is well.
 *
 * A read gives up after `READ_LIMIT_MS`. Anything else waits for as long as it takes, since giving
 * up on a change would hide whether it was made; `limitMs` is for a POST that only reads.
 *
 * It looks `fetch` up when called, not when loaded, so the role-refresh wrapper installed on
 * `window.fetch` (components/core-role-refresh.tsx) and test doubles still apply.
 */
export function tracedFetch(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
  limitMs?: number
): ReturnType<typeof fetch> {
  const given = input instanceof Request ? input : undefined
  const headers = new Headers(init?.headers ?? given?.headers)
  headers.set(TRACE_HEADER, newTraceId())
  const isRead = (init?.method ?? given?.method ?? "GET") === "GET"
  const giveUpAfter = limitMs ?? (isRead ? READ_LIMIT_MS : undefined)
  let request: Promise<Response>
  if (giveUpAfter === undefined)
    request = globalThis.fetch(input, { ...init, headers })
  else {
    const callers = init?.signal ?? given?.signal
    const { signal, answered } = withLimit(
      giveUpAfter,
      callers ? [callers] : []
    )
    request = globalThis.fetch(input, { ...init, headers, signal })
    request.then(answered, answered)
  }
  watchBackend(input, request)
  return request
}
