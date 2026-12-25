import { newTraceId, TRACE_HEADER } from "@eido/schemas"

import { CORE_ROLE_REFRESH_PATH } from "@/lib/auth/core-role-path"

const CORE_PREFIX = "/api/core/"

type Fetch = typeof fetch

function requestPath(input: Parameters<Fetch>[0]): string | null {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url
  try {
    return new URL(raw, "http://eido.invalid").pathname
  } catch {
    return null
  }
}

/** The trace id the request carries, so the refresh joins its trace; a fresh one when it has none. */
function traceIdOf(
  input: Parameters<Fetch>[0],
  init: Parameters<Fetch>[1]
): string {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined)
  )
  return headers.get(TRACE_HEADER) ?? newTraceId()
}

/** Whether `response` is core refusing for want of a valid role assertion. */
async function isUnauthenticated(response: Response): Promise<boolean> {
  if (response.status !== 401) return false
  try {
    const body = (await response.clone().json()) as {
      error?: { code?: unknown }
    }
    return body.error?.code === "unauthenticated"
  } catch {
    return false
  }
}

/**
 * Wraps `fetch` so a core request refused with 401 `unauthenticated` (the role assertion cookie
 * is missing or has lapsed, ADR 0010) gets a fresh cookie from the web app and is sent again,
 * once. A second 401 is returned as is, so a lost Auth0 session surfaces as before. Requests
 * that are not to /api/core, and every other response, pass through untouched.
 */
export function withCoreRoleRefresh(base: Fetch): Fetch {
  return async (input, init) => {
    const response = await base(input, init)
    const path = requestPath(input)
    if (!path?.startsWith(CORE_PREFIX) || !(await isUnauthenticated(response)))
      return response
    try {
      const refreshed = await base(CORE_ROLE_REFRESH_PATH, {
        method: "POST",
        cache: "no-store",
        headers: { [TRACE_HEADER]: traceIdOf(input, init) },
      })
      if (!refreshed.ok) return response
    } catch {
      return response
    }
    return base(input, init)
  }
}
