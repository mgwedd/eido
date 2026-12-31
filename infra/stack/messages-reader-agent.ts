// The Messages reader's LaunchAgent on the login stack (#1381, ADR 0017, "Amendment: the login
// stack"). It is the plane's reader (infra/host/messages-reader.ts) with two differences: the
// binary sits in the owner's own stack directory, and the gate is the owner's process, which the
// command line says with `--gate-is-owner`. `pnpm install:messages-reader` loads it.
import { posix } from "node:path"
import {
  validateMessagesReaderContacts,
  validateMessagesReaderDoctor,
  validateMessagesReaderResponse,
  type MessagesReaderContacts,
} from "@eido/schemas"
import {
  MESSAGES_READER_LABEL,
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

/** Whether the agent installed now is the one this checkout would write. */
export function readerAgentIsCurrent(
  deps: EventKitAgentDeps,
  stackDir: string
): boolean {
  const paths = loginReaderPaths(stackDir, deps.home)
  return deps.files.read(paths.plist) === loginReaderPlist(paths, deps.uid)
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

/**
 * The reader's Contacts permission from a `doctor` or `ask_contacts` answer. Undefined when the
 * answer has none: a failure, or a reader older than the field.
 */
export function readerContacts(
  reply: ReaderReply
): MessagesReaderContacts["contacts"] | undefined {
  if (reply.kind !== "reply") return undefined
  const envelope = validateMessagesReaderResponse(reply.body)
  if (!envelope.ok || !envelope.value.ok) return undefined
  const { result } = envelope.value
  const doctor = validateMessagesReaderDoctor(result)
  if (doctor.ok) return doctor.value.contacts
  const asked = validateMessagesReaderContacts(result)
  return asked.ok ? asked.value.contacts : undefined
}
