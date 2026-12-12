import { lstatSync } from "node:fs"
import { assertSocketPath, socketRefusal } from "../session-bridge/client"
import { trustedAncestors } from "../trusted-ancestors"
import type { Lstat } from "../trusted-ancestors"

// The Messages reader's settings (ADR 0017, decisions 5 and 13). The reader runs in the owner's
// login session and holds Full Disk Access; the gate reaches it over a Unix socket with the
// session bridge's trust rules (#892): the socket and every directory above it must be the
// owner's (or root's), checked here at start and again before every connect.

/** The reader's socket, `<ownerRunDir>/messages-reader/reader.sock`. */
export const MESSAGES_READER_SOCKET_ENV = "EIDO_MESSAGES_READER_SOCKET"
/** The uid of the owner's login session, which runs the reader and must own its socket. */
export const MESSAGES_READER_UID_ENV = "EIDO_MESSAGES_READER_UID"

export type MessagesReaderConfig = { socketPath: string; ownerUid: number }

/** What the start check reads from the host; tests pass doubles for both. */
export type ReaderHost = { platform: NodeJS.Platform; lstat: Lstat }

const host: ReaderHost = { platform: process.platform, lstat: lstatSync }

const untrusted = () =>
  new Error(
    `${MESSAGES_READER_SOCKET_ENV} must be a socket owned by ${MESSAGES_READER_UID_ENV}, with no group or world write bit, in directories only that uid or root can change`
  )

function absent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

/**
 * Reads `EIDO_MESSAGES_READER_SOCKET` and `EIDO_MESSAGES_READER_UID`, which are set together.
 * Neither set, or any platform but macOS, leaves the reader unconfigured: the gate then serves no
 * Messages read and the connector is not probed. A socket that exists must be the owner's; an
 * absent one is allowed (the owner's session may start the reader later) when every directory
 * above it passes the same rules.
 */
export function messagesReaderConfig(
  env: Readonly<Record<string, string | undefined>>,
  check: ReaderHost = host
): { messagesReader?: MessagesReaderConfig } {
  const socketPath = env[MESSAGES_READER_SOCKET_ENV] ?? ""
  const uid = env[MESSAGES_READER_UID_ENV] ?? ""
  if (socketPath === "" && uid === "") return {}
  if (socketPath === "" || uid === "")
    throw new Error(
      `${MESSAGES_READER_SOCKET_ENV} and ${MESSAGES_READER_UID_ENV} must be set together`
    )
  // Messages and its chat.db exist only on macOS (ADR 0017, decision 13).
  if (check.platform !== "darwin") return {}
  assertSocketPath(socketPath, MESSAGES_READER_SOCKET_ENV)
  if (!/^(0|[1-9][0-9]{0,9})$/.test(uid) || Number(uid) > 0xffff_ffff)
    throw new Error(`${MESSAGES_READER_UID_ENV} must be a numeric uid`)
  const ownerUid = Number(uid)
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
  return { messagesReader: { socketPath, ownerUid } }
}
