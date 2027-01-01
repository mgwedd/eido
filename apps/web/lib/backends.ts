/** The two servers behind the web app. Each can be down while the pages still load. */
export type Backend = "core" | "gate"

/** Which of them do not answer. */
export type BackendsDown = "none" | Backend | "both"

const PREFIX: Readonly<Record<Backend, string>> = {
  core: "/api/core/",
  gate: "/api/gate/",
}

/** A light read of each, to ask whether it answers at all. Any answer of its own counts. */
export const BACKEND_PROBE: Readonly<Record<Backend, string>> = {
  core: "/api/core/profile",
  gate: "/api/gate/passkey/status",
}

/** Which backend a request goes to, or null for the web server's own routes. */
export function backendOf(input: Parameters<typeof fetch>[0]): Backend | null {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url
  let path = raw
  try {
    path = new URL(raw).pathname
  } catch {
    // Already a path.
  }
  if (path.startsWith(PREFIX.core)) return "core"
  return path.startsWith(PREFIX.gate) ? "gate" : null
}

const PROXY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504])

/**
 * Whether the backend itself wrote this answer. Tailscale answers 502, 503 or 504 for one that is
 * down, with no JSON; core and the gate always send JSON with theirs (a busy model, for example).
 */
export function answeredItself(response: Response): boolean {
  return (
    !PROXY_STATUSES.has(response.status) ||
    (response.headers.get("content-type") ?? "").includes("json")
  )
}

type Heard = "answered" | "proxy-error" | "network-error" | "slow"
type Listener = (backend: Backend, heard: Heard) => void
const listeners = new Set<Listener>()

/** Hears how every request to core or the gate went. Returns the function that stops it. */
export function onBackendHeard(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** After this long without an answer the app asks whether the Mac is there at all. */
const SLOW_MS = 8_000

/** Reports one request to the listeners. The caller's promise is not touched. */
export function watchBackend(
  input: Parameters<typeof fetch>[0],
  request: Promise<Response>
): void {
  if (listeners.size === 0) return
  const backend = backendOf(input)
  if (backend === null) return
  const tell = (heard: Heard) => {
    for (const listener of listeners) listener(backend, heard)
  }
  const timer = setTimeout(() => tell("slow"), SLOW_MS)
  request.then(
    (response) => {
      clearTimeout(timer)
      tell(answeredItself(response) ? "answered" : "proxy-error")
    },
    (error: unknown) => {
      clearTimeout(timer)
      // `fetch` gives a TypeError for a network failure; an aborted request says nothing.
      if (error instanceof TypeError) tell("network-error")
    }
  )
}

let down: BackendsDown = "none"
const subscribers = new Set<() => void>()

export const backendsDown = (): BackendsDown => down

export function subscribeBackends(onChange: () => void): () => void {
  subscribers.add(onChange)
  return () => subscribers.delete(onChange)
}

export function isDown(state: BackendsDown, backend: Backend): boolean {
  return state === "both" || state === backend
}

/** Records that a backend stopped answering, or answers again. */
export function setBackend(backend: Backend, answers: boolean): void {
  const other: Backend = backend === "core" ? "gate" : "core"
  const otherDown = isDown(down, other)
  const next: BackendsDown = answers
    ? otherDown
      ? other
      : "none"
    : otherDown
      ? "both"
      : backend
  if (next === down) return
  down = next
  for (const notify of subscribers) notify()
}
