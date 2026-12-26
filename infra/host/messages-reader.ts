// The Messages reader's part of the host plane (#1147, ADR 0017): a login agent that runs
// `eido-messages-reader` in the owner's own session, because chat.db is readable only with Full
// Disk Access, which the owner grants to that one binary (not to the session bridge, so the bridge
// never holds it). The reader listens on a Unix socket in a directory the owner owns; only the
// gate user may connect, through an ACL entry that new files in that directory inherit, exactly
// as for the session bridge (the reader makes a fresh socket, mode 0600, on every start). Pure
// functions that return text and `Step`s; `plane.ts` wires them in and nothing here touches the
// system. macOS only: the plane itself is macOS only.
import { asOwner, type Step } from "./plane-base.ts"
import { loginAgentPlist, WRITE_AGENT_PLIST } from "./session-bridge.ts"

export const MESSAGES_READER_LABEL = "com.eido.messages.reader"
export const MESSAGES_READER_DIR_NAME = "messages-reader"
export const MESSAGES_READER_SOCKET_NAME = "reader.sock"
export const MESSAGES_READER_PRODUCT = "eido-messages-reader"

/** The environment variables the gate reads to find the reader (ADR 0017, decision 5). */
export const MESSAGES_READER_SOCKET_ENV = "EIDO_MESSAGES_READER_SOCKET"
export const MESSAGES_READER_UID_ENV = "EIDO_MESSAGES_READER_UID"

/** `sizeof(sun_path)` on macOS, the terminating NUL included: a longer path cannot be bound. */
const SUN_PATH_BYTES = 104

const INSTALL = "/usr/bin/install"
const LAUNCHCTL = "/bin/launchctl"
const RM = "/bin/rm"

export type MessagesReaderPaths = {
  /** Root-owned: the reader binary the agent runs. Outside `app`, which rsync `--delete` rewrites. */
  dir: string
  reader: string
  /** Owned by the owner at 0700, under the owner's stack run dir. */
  socketDir: string
  socket: string
  plistDir: string
  plist: string
  /** The owner's private log directory, shared with the stack's own agent. */
  logDir: string
  outLog: string
  errLog: string
}

export function messagesReaderPaths(input: {
  root: string
  ownerHome: string
  ownerRunDir: string
}): MessagesReaderPaths {
  const dir = `${input.root}/${MESSAGES_READER_DIR_NAME}`
  const socketDir = `${input.ownerRunDir}/${MESSAGES_READER_DIR_NAME}`
  const plistDir = `${input.ownerHome}/Library/LaunchAgents`
  const logDir = `${input.ownerHome}/Library/Logs/eido-dev`
  return {
    dir,
    reader: `${dir}/${MESSAGES_READER_PRODUCT}`,
    socketDir,
    socket: `${socketDir}/${MESSAGES_READER_SOCKET_NAME}`,
    plistDir,
    plist: `${plistDir}/${MESSAGES_READER_LABEL}.plist`,
    logDir,
    outLog: `${logDir}/messages-reader.out.log`,
    errLog: `${logDir}/messages-reader.err.log`,
  }
}

export type MessagesReaderInput = {
  /** The owner's uid: the agent's launchd domain, and the uid the gate requires of the socket. */
  ownerUid: number
  /** The owner's built `eido-messages-reader` (`swift build -c release` in `apps/helper`). */
  reader: string
}

/** Throws on a setting the reader would refuse to start with, before any script is printed. */
export function checkMessagesReader(
  paths: MessagesReaderPaths,
  input: MessagesReaderInput
): void {
  if (!Number.isInteger(input.ownerUid) || input.ownerUid < 0)
    throw new Error("the messages reader needs the owner's numeric user id")
  if (!input.reader.startsWith("/") || input.reader.includes("\0"))
    throw new Error(
      `--messages-reader must be an absolute path, not ${JSON.stringify(input.reader)}`
    )
  if (Buffer.byteLength(paths.socket) >= SUN_PATH_BYTES)
    throw new Error(
      `the messages reader socket path ${paths.socket} is ${String(Buffer.byteLength(paths.socket))} bytes; a Unix socket path must be shorter than ${String(SUN_PATH_BYTES)}`
    )
}

/**
 * What launchd runs: the root-owned copy, the socket, and the uid the reader admits for every
 * operation (the gate's). The reader itself admits the owner's uid for `status`, `doctor`
 * and `ask_contacts`.
 */
export function messagesReaderProgramArguments(
  paths: MessagesReaderPaths,
  gateUid: number
): string[] {
  return [paths.reader, "--socket", paths.socket, "--gate-uid", String(gateUid)]
}

export function messagesReaderPlist(
  paths: MessagesReaderPaths,
  gateUid: number
): string {
  return loginAgentPlist({
    label: MESSAGES_READER_LABEL,
    args: messagesReaderProgramArguments(paths, gateUid),
    outLog: paths.outLog,
    errLog: paths.errLog,
  })
}

/**
 * Puts the reader in a root-owned directory as a real file, so neither the owner's account nor the
 * gate's can swap the binary that holds Full Disk Access. `install` copies the content of a
 * symlinked source, so a link as the source still yields a regular file.
 */
export function messagesReaderInstallSteps(
  paths: MessagesReaderPaths,
  input: MessagesReaderInput
): Step[] {
  return [
    {
      argv: [
        INSTALL,
        "-d",
        "-o",
        "root",
        "-g",
        "wheel",
        "-m",
        "0755",
        paths.dir,
      ],
    },
    { argv: [RM, "-f", paths.reader] },
    {
      argv: [
        INSTALL,
        "-o",
        "root",
        "-g",
        "wheel",
        "-m",
        "0755",
        input.reader,
        paths.reader,
      ],
    },
  ]
}

/**
 * The owner's socket directory at 0700, then its ACL entries (`plane.ts` builds them with
 * `bridgeAces`: gate `search` down the path, one inherited read and write entry on the directory).
 * The caller has already checked that the run dir exists (`install -d` would create it as root
 * otherwise).
 */
export function messagesReaderSocketDirSteps(
  paths: MessagesReaderPaths,
  owner: string,
  aces: readonly { path: string; ace: string }[]
): Step[] {
  const steps: Step[] = [
    { argv: [INSTALL, "-d", "-m", "0700", paths.socketDir] },
    ...aces.map(({ path, ace }) => ({
      argv: ["/bin/chmod", "+a", ace, path],
    })),
  ]
  return steps.map((step) => asOwner(owner, step))
}

/** All agent setup, in the owner's account, after the ACLs are in place. */
export function messagesReaderAgentSteps(
  paths: MessagesReaderPaths,
  input: MessagesReaderInput,
  owner: string,
  gateUid: number
): Step[] {
  const domain = `gui/${String(input.ownerUid)}`
  const steps: Step[] = [
    { argv: [INSTALL, "-d", "-m", "0755", paths.plistDir] },
    { argv: [INSTALL, "-d", "-m", "0700", paths.logDir] },
    {
      argv: ["/bin/sh", "-eu", "-c", WRITE_AGENT_PLIST, "sh", paths.plist],
      stdin: messagesReaderPlist(paths, gateUid),
    },
    {
      argv: [LAUNCHCTL, "bootout", `${domain}/${MESSAGES_READER_LABEL}`],
      mayFail: true,
    },
    { argv: [LAUNCHCTL, "bootstrap", domain, paths.plist] },
  ]
  return steps.map((step) => asOwner(owner, step))
}

/** Stops the agent and deletes its plist and logs. Safe to run when the reader was never applied. */
export function messagesReaderStopSteps(
  paths: MessagesReaderPaths,
  owner: string,
  ownerUid: number | undefined
): Step[] {
  const steps: Step[] = []
  if (ownerUid !== undefined)
    steps.push({
      argv: [
        LAUNCHCTL,
        "bootout",
        `gui/${String(ownerUid)}/${MESSAGES_READER_LABEL}`,
      ],
      mayFail: true,
    })
  steps.push({ argv: [RM, "-f", paths.plist, paths.outLog, paths.errLog] })
  return steps.map((step) => asOwner(owner, step))
}

/** Remove the socket and binary directories after their ACL entries are gone. */
export function messagesReaderRemoveSteps(
  paths: MessagesReaderPaths,
  owner: string
): Step[] {
  return [
    asOwner(owner, { argv: [RM, "-rf", paths.socketDir] }),
    { argv: [RM, "-rf", paths.dir] },
  ]
}
