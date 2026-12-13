import { lstatSync } from "node:fs"
import { assertSocketPath, socketRefusal } from "../session-bridge/client"
import { trustedAncestors } from "../trusted-ancestors"
import type { Lstat } from "../trusted-ancestors"

// The Eido Helper's own LaunchAgent (#1263, ADR 0020). macOS credits a calendar or reminders
// grant to the process that runs, so a Helper the gate spawned was credited to node; the gate
// now reaches `eido-helper --eventkit-agent` over a Unix socket instead. The agent runs as the
// owner, as the gate does on the login stack, so the socket and every directory above it must
// be the gate's own uid's (or root's), checked here at start and again before every connect.
// Under the plane split the session bridge serves EventKit and this setting is not read.

/** The agent's socket, `<runDir>/eventkit-helper/helper.sock` on the login stack. */
export const EVENTKIT_HELPER_SOCKET_ENV = "EIDO_EVENTKIT_HELPER_SOCKET"

export type EventKitAgentConfig = { socketPath: string; ownerUid: number }

/** What the start check reads from the host; tests pass doubles. */
export type AgentHost = {
  platform: NodeJS.Platform
  lstat: Lstat
  uid: number | undefined
}

const host: AgentHost = {
  platform: process.platform,
  lstat: lstatSync,
  uid: process.getuid?.(),
}

const untrusted = () =>
  new Error(
    `${EVENTKIT_HELPER_SOCKET_ENV} must be a socket owned by the gate's user, with no group or world write bit, in directories only that user or root can change`
  )

function absent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

/**
 * Reads `EIDO_EVENTKIT_HELPER_SOCKET`. Unset, or any platform but macOS, leaves the agent
 * unconfigured. A socket that exists must be the gate user's; an absent one is allowed (launchd
 * may start the agent after the gate) when every directory above it passes the same rules.
 */
export function eventKitAgentConfig(
  env: Readonly<Record<string, string | undefined>>,
  check: AgentHost = host
): { eventKitAgent?: EventKitAgentConfig } {
  const socketPath = env[EVENTKIT_HELPER_SOCKET_ENV] ?? ""
  if (socketPath === "" || check.platform !== "darwin") return {}
  assertSocketPath(socketPath, EVENTKIT_HELPER_SOCKET_ENV)
  const ownerUid = check.uid
  if (ownerUid === undefined)
    throw new Error(`${EVENTKIT_HELPER_SOCKET_ENV} needs a POSIX user`)
  let refusal
  try {
    refusal = socketRefusal(socketPath, ownerUid, check.lstat)
  } catch (error) {
    if (!absent(error)) throw untrusted()
    try {
      refusal = trustedAncestors(socketPath, ownerUid, check.lstat)
        ? undefined
        : "untrusted"
    } catch {
      throw untrusted()
    }
  }
  if (refusal !== undefined) throw untrusted()
  return { eventKitAgent: { socketPath, ownerUid } }
}
