// The Messages reader's LaunchAgent on the login stack (#1381, ADR 0017, "Amendment: the login
// stack"). It is the plane's reader (infra/host/messages-reader.ts) with two differences: the
// binary sits in the owner's own stack directory, and the gate is the owner's process, which the
// command line says with `--gate-is-owner`. `pnpm install:messages-reader` loads it.
import { posix } from "node:path"
import {
  validateMessagesReaderDoctor,
  validateMessagesReaderResponse,
} from "@eido/schemas"
import {
  MESSAGES_READER_DIR_NAME,
  MESSAGES_READER_LABEL,
  MESSAGES_READER_PRODUCT,
  MESSAGES_READER_SOCKET_NAME,
  checkMessagesReader,
  messagesReaderPaths,
  messagesReaderProgramArguments,
  type MessagesReaderPaths,
} from "../host/messages-reader.ts"
import { loginAgentPlist } from "../host/session-bridge.ts"
import {
  bootstrap,
  unload,
  type EventKitAgentDeps,
} from "./eventkit-helper-agent.ts"
import type { ReaderReply } from "./messages-reader-client.ts"

/** The reader's socket under the stack's run directory, where the gate is told to look. */
export const loginReaderSocket = (runDir: string): string =>
  posix.join(runDir, MESSAGES_READER_DIR_NAME, MESSAGES_READER_SOCKET_NAME)

/** The installed binary: its presence is what turns the reader on for the stack. */
export const loginReaderBinary = (stackDir: string): string =>
  posix.join(stackDir, MESSAGES_READER_DIR_NAME, MESSAGES_READER_PRODUCT)

export function loginReaderPaths(
  stackDir: string,
  home: string
): MessagesReaderPaths {
  return messagesReaderPaths({
    root: stackDir,
    ownerHome: home,
    ownerRunDir: posix.join(stackDir, "run"),
  })
}

export function loginReaderPlist(
  paths: MessagesReaderPaths,
  uid: number
): string {
  return loginAgentPlist({
    label: MESSAGES_READER_LABEL,
    args: [...messagesReaderProgramArguments(paths, uid), "--gate-is-owner"],
    outLog: paths.outLog,
    errLog: paths.errLog,
  })
}

/**
 * Writes the agent's plist and (re)loads it. The socket's directory is made private first: the
 * reader does not make it, and the gate refuses a socket under a directory others can change.
 */
export async function loadMessagesReaderAgent(
  deps: EventKitAgentDeps,
  stackDir: string
): Promise<MessagesReaderPaths> {
  const paths = loginReaderPaths(stackDir, deps.home)
  checkMessagesReader(paths, { ownerUid: deps.uid, reader: paths.reader })
  deps.files.ensurePrivateDir(paths.socketDir)
  deps.files.ensurePrivateDir(paths.logDir)
  await unload(deps, MESSAGES_READER_LABEL)
  deps.files.write(paths.plist, loginReaderPlist(paths, deps.uid))
  await bootstrap(deps, paths.plist)
  return paths
}

/** `launchctl` arguments that restart the reader, so it opens chat.db under a new grant. */
export const kickstartReaderArgs = (uid: number): string[] => [
  "kickstart",
  "-k",
  `gui/${uid}/${MESSAGES_READER_LABEL}`,
]

/** What the reader's `doctor` answer means to the install. */
export type ReaderAccess =
  "ready" | "no_full_disk_access" | "schema_mismatch" | "unreachable"

export function readerAccess(reply: ReaderReply): ReaderAccess {
  if (reply.kind !== "reply") return "unreachable"
  const envelope = validateMessagesReaderResponse(reply.body)
  if (!envelope.ok) return "schema_mismatch"
  if (!envelope.value.ok) {
    if (envelope.value.code === "no_full_disk_access")
      return "no_full_disk_access"
    return envelope.value.code === "schema_mismatch"
      ? "schema_mismatch"
      : "unreachable"
  }
  const doctor = validateMessagesReaderDoctor(envelope.value.result)
  if (!doctor.ok) return "schema_mismatch"
  return doctor.value.fullDiskAccess ? "ready" : "no_full_disk_access"
}
