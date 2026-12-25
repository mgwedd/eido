// eido's own helpers on this Mac: the calendar helper, the Messages reader and the folder helper.
// Each is asked for in the shape the gate uses it: installed, pinned, running, and built from the
// sources this eido has.
import {
  fact,
  validateMessagesReaderDoctor,
  validateMessagesReaderResponse,
  type CheckCode,
  type MessagesReaderDoctor,
} from "@eido/schemas"

import {
  MESSAGES_READER_DIR_NAME,
  MESSAGES_READER_LABEL,
  MESSAGES_READER_PRODUCT,
  MESSAGES_READER_SOCKET_NAME,
} from "../../host/messages-reader.ts"
import { PLANE_ROOT } from "../../host/plane-base.ts"
import { loginReaderBinary, planeOf, stackDirOf, type Env } from "../config.ts"
import { readEventKitAgentState } from "../eventkit-helper-agent.ts"
import {
  HELPER_SOURCES,
  sourceRecordPath,
  type HelperName,
} from "../helper-source.ts"
import { setting, type Found, type HostProbe } from "./probe.ts"

/**
 * Whether `binary` was built from other sources than this eido has. A helper installed before the
 * installers kept a record is judged by its age: it lags when its sources changed after it was built.
 */
async function lagsBehind(
  probe: HostProbe,
  binary: string,
  helper: HelperName
): Promise<boolean> {
  const recorded = probe.files.read(sourceRecordPath(binary))?.trim()
  const here = probe.helperSource(helper)
  if (recorded !== undefined && here !== undefined) return recorded !== here
  const builtAt = probe.files.modifiedAt(binary)
  const run = await probe.exec("git", [
    "-C",
    probe.repoRoot,
    "log",
    "-1",
    "--format=%ct",
    "HEAD",
    "--",
    ...HELPER_SOURCES[helper],
  ])
  const changedAt = Number(run.stdout.trim()) * 1000
  return builtAt !== undefined && run.code === 0 && changedAt > builtAt
}

/** The calendar helper on the login stack; the plane split has the session bridge instead (#825). */
export async function appleHelperFact(probe: HostProbe): Promise<Found[]> {
  const { uid } = probe
  if (probe.platform !== "darwin" || uid === undefined) return []
  if (planeOf(probe.env) === "split") return []
  const binary = setting(probe.env, "EIDO_EVENTKIT_HELPER")
  const pin = setting(probe.env, "EIDO_EVENTKIT_HELPER_SHA256")
  if (binary === undefined || pin === undefined)
    return [
      {
        fact: fact("apple.helper", "missing"),
        technical:
          "EIDO_EVENTKIT_HELPER and EIDO_EVENTKIT_HELPER_SHA256 are not both set",
      },
    ]
  if (!probe.files.exists(binary))
    return [
      {
        fact: fact("apple.helper", "not-running"),
        technical: `no helper at ${binary}`,
      },
    ]
  const actual = await probe.sha256(binary)
  if (actual !== pin)
    return [
      {
        fact: fact("apple.helper", "older"),
        technical: `${binary} is ${actual}, and stack.env pins ${pin}`,
      },
    ]
  if (await lagsBehind(probe, binary, "eido-helper"))
    return [
      {
        fact: fact("apple.helper", "older"),
        technical: `${binary} was built from older sources than ${probe.repoRoot}`,
      },
    ]
  const agent = await readEventKitAgentState({ ...probe, uid })
  return agent.kind === "loaded" && agent.job.state === "running"
    ? [{ fact: fact("apple.helper", "ready") }]
    : [
        {
          fact: fact("apple.helper", "not-running"),
          technical: `com.eido.eventkit-helper is ${agent.kind === "loaded" ? (agent.job.state ?? "in an unknown state") : agent.kind}; see ~/Library/Logs/eido-dev/eventkit-helper.err.log`,
        },
      ]
}

/** The folder helper, which the gate runs itself for each file operation (ADR 0006). */
export async function fileHelperFact(probe: HostProbe): Promise<Found> {
  const binary = setting(probe.env, "EIDO_FILE_HELPER_PATH")
  const pin = setting(probe.env, "EIDO_FILE_HELPER_SHA256")
  if (binary === undefined)
    return {
      fact: fact("files.helper", "missing"),
      technical: "EIDO_FILE_HELPER_PATH is not set",
    }
  if (!probe.files.exists(binary))
    return {
      fact: fact("files.helper", "gone"),
      technical: `no helper at ${binary}`,
    }
  const actual = await probe.sha256(binary)
  if (actual !== pin)
    return {
      fact: fact("files.helper", "older"),
      technical: `${binary} is ${actual}, and stack.env pins ${pin ?? "nothing"}`,
    }
  return (await lagsBehind(probe, binary, "eido-file-helper"))
    ? {
        fact: fact("files.helper", "older"),
        technical: `${binary} was built from older sources than ${probe.repoRoot}`,
      }
    : { fact: fact("files.helper", "ready") }
}

/** Where the plane, and the login stack, put the reader's socket: the owner's stack run dir (ADR 0017, decision 5). */
const messagesReaderSocket = (env: Env, home: string): string =>
  `${stackDirOf("darwin", env, home)}/run/${MESSAGES_READER_DIR_NAME}/${MESSAGES_READER_SOCKET_NAME}`

const MESSAGES_READER_INSTALLED_PATH = `${PLANE_ROOT}/${MESSAGES_READER_DIR_NAME}/${MESSAGES_READER_PRODUCT}`

/** What the reader's own Contacts permission means for the names beside numbers. */
const NAMES = {
  granted: "on",
  denied: "denied",
  not_asked: "not-asked",
} as const satisfies Record<
  NonNullable<MessagesReaderDoctor["contacts"]>,
  CheckCode<"messages.names">
>

/**
 * The Messages reader (#1147, ADR 0017): the owner's login agent that reads chat.db, installed by
 * the plane plan on the split plane and by `pnpm install:messages-reader` on the login stack
 * (#1381). It is asked over its socket, as the owner, and answers only whether it can open chat.db
 * and Contacts, and four row counts, never an identifier or text.
 */
export async function messagesReaderFact(probe: HostProbe): Promise<Found[]> {
  if (probe.platform !== "darwin") return []
  const split = planeOf(probe.env) === "split"
  const binary = split
    ? MESSAGES_READER_INSTALLED_PATH
    : loginReaderBinary(stackDirOf("darwin", probe.env, probe.home))
  const found = (
    code: Parameters<typeof fact<"messages.reader">>[1],
    technical: string
  ): Found[] => [{ fact: fact("messages.reader", code), technical }]
  const reply = await probe.readerDoctor(
    messagesReaderSocket(probe.env, probe.home)
  )
  const installed = probe.files.exists(
    `${probe.home}/Library/LaunchAgents/${MESSAGES_READER_LABEL}.plist`
  )
  const again = split
    ? "run the plane plan again (infra/plane-split.md, --messages-reader)"
    : "run pnpm install:messages-reader"
  switch (reply.kind) {
    case "absent":
      return installed
        ? found(
            "not-running",
            "no socket; see ~/Library/Logs/eido-dev/messages-reader.err.log"
          )
        : found("missing", `not installed; to read Messages, ${again}`)
    case "down":
      return found(
        "not-running",
        `${reply.detail}; see ~/Library/Logs/eido-dev/messages-reader.err.log`
      )
    case "denied":
      return found("not-running", `the socket refused this account; ${again}`)
    case "malformed":
      return found("older", "it answered with something that is not a reply")
    case "reply":
      break
  }
  const noAccess = `${binary} has no Full Disk Access`
  const envelope = validateMessagesReaderResponse(reply.body)
  if (!envelope.ok)
    return found("older", "its answer does not match the reader contract")
  if (!envelope.value.ok) {
    const { code } = envelope.value
    if (code === "no_full_disk_access") return found("no-access", noAccess)
    return code === "schema_mismatch"
      ? found("new-layout", "chat.db has a layout this reader does not know")
      : found("not-running", `it refused the doctor request (${code})`)
  }
  const doctor = validateMessagesReaderDoctor(envelope.value.result)
  if (!doctor.ok)
    return found("older", "its doctor answer does not match the contract")
  const { fullDiskAccess, counts, contacts } = doctor.value
  if (contacts === undefined)
    return found("older", "it does not say whether it may see Contacts")
  const names: Found = { fact: fact("messages.names", NAMES[contacts]) }
  if (!fullDiskAccess) return [...found("no-access", noAccess), names]
  if (counts === null)
    return [
      ...found("new-layout", "it opens chat.db and finds no row counts"),
      names,
    ]
  if (!split && (await lagsBehind(probe, binary, "eido-messages-reader")))
    return [
      ...found(
        "older",
        `${binary} was built from older sources than ${probe.repoRoot}`
      ),
      names,
    ]
  return [
    ...found(
      "ready",
      `${String(counts.chats)} chats, ${String(counts.messages)} messages`
    ),
    names,
  ]
}
