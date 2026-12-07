/**
 * Where the gate reaches the optional local Headroom proxy (ADR 0012, decisions 6 and 7), read
 * from the `EIDO_HEADROOM_URL` and `EIDO_HEADROOM_SOCKET` settings. This is the one reader: the
 * gate dials the address it returns, and `infra/host/egress.ts` opens the same loopback port on
 * the gate user's pf allowlist from the same settings (#1076), so the two cannot disagree. A Unix
 * socket is not TCP, so pf has no port rule for it.
 */

export const HEADROOM_URL_ENV = "EIDO_HEADROOM_URL"
export const HEADROOM_SOCKET_ENV = "EIDO_HEADROOM_SOCKET"
/** `headroom proxy`'s own port, used when neither setting is set. */
export const HEADROOM_DEFAULT_PORT = 8787

const LOOPBACK_HOSTS = ["127.0.0.1", "::1"] as const
export type HeadroomLoopbackHost = (typeof LOOPBACK_HOSTS)[number]

export type HeadroomSetting =
  | { kind: "tcp"; host: HeadroomLoopbackHost; port: number }
  | { kind: "unix"; socketPath: string }

const BAD_URL = (value: string) =>
  new Error(
    `${HEADROOM_URL_ENV} must be http://127.0.0.1 or http://[::1] with an optional port (loopback only), not ${JSON.stringify(value)}`
  )

/** A POSIX absolute path, or a Windows drive or UNC path. */
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/

function tcpSetting(value: string): HeadroomSetting {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw BAD_URL(value)
  }
  const host = url.hostname === "[::1]" ? "::1" : url.hostname
  const loopback = LOOPBACK_HOSTS.find((candidate) => candidate === host)
  if (
    url.protocol !== "http:" ||
    loopback === undefined ||
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw BAD_URL(value)
  const port = url.port === "" ? HEADROOM_DEFAULT_PORT : Number(url.port)
  return { kind: "tcp", host: loopback, port }
}

/**
 * Where Headroom answers: `EIDO_HEADROOM_SOCKET` (an absolute Unix socket path), or
 * `EIDO_HEADROOM_URL` (loopback only), or `http://127.0.0.1:8787`, `headroom proxy`'s default.
 * Any other address throws, so the gate refuses to start (and the pf plan refuses to build)
 * rather than send a vendor key off the host.
 */
export function parseHeadroomSetting(
  env: Readonly<Record<string, string | undefined>>
): HeadroomSetting {
  const url = env[HEADROOM_URL_ENV] ?? ""
  const socketPath = env[HEADROOM_SOCKET_ENV] ?? ""
  if (url !== "" && socketPath !== "")
    throw new Error(
      `${HEADROOM_URL_ENV} and ${HEADROOM_SOCKET_ENV} are alternatives: set one`
    )
  if (socketPath !== "") {
    if (!ABSOLUTE_PATH.test(socketPath))
      throw new Error(`${HEADROOM_SOCKET_ENV} must be an absolute path`)
    return { kind: "unix", socketPath }
  }
  return tcpSetting(
    url === "" ? `http://127.0.0.1:${String(HEADROOM_DEFAULT_PORT)}` : url
  )
}
