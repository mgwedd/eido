import { newTraceId, TRACE_HEADER } from "@eido/schemas"
import { watchBackend } from "@/lib/backends"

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
 * It looks `fetch` up when called, not when loaded, so the role-refresh wrapper installed on
 * `window.fetch` (components/core-role-refresh.tsx) and test doubles still apply.
 */
export function tracedFetch(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1]
): ReturnType<typeof fetch> {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined)
  )
  headers.set(TRACE_HEADER, newTraceId())
  const request = globalThis.fetch(input, { ...init, headers })
  watchBackend(input, request)
  return request
}
