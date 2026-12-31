import {
  validateGateAdminStack,
  validateStackJobStatus,
  validateStackLoginItem,
} from "@eido/schemas"
import type {
  GateAdminStack,
  GateSetup,
  StackJobRequest,
  StackJobStatus,
} from "@eido/schemas"
import { callGate } from "@/lib/admin/gate"
import type { GateOutcome } from "@/lib/admin/gate"
import type { BackupStatus, ChainStatus } from "@/lib/settings"
import { count } from "@/lib/setup/words"

// The parts of eido that run on the Mac, by what they do for the person. Only the two the
// supervisor controls can be turned on and off: stopping the gate or the web server would take
// away the page the button is on.

export type StackProcess = StackJobStatus["processes"][number]

/** The parts that can be turned on, off and restarted. */
export type ControlledPart = StackJobRequest["names"][number]
export type StackVerb = "start" | "stop" | "restart"

export const PART_NAMES: Readonly<Record<StackProcess["name"], string>> = {
  gate: "Approvals and sign-in",
  web: "This app",
  core: "Mail, calendar and files",
  llama: "AI on this Mac",
}

const ORDER = ["gate", "web", "core", "llama"] as const

export const inOrder = (processes: readonly StackProcess[]): StackProcess[] =>
  ORDER.flatMap((name) => processes.filter((part) => part.name === name))

const isControlled = (name: StackProcess["name"]): name is ControlledPart =>
  name === "core" || name === "llama"

/** One part by its name; several by their number, since a name can hold a list of its own. */
export function partList(names: readonly StackProcess["name"][]): string {
  const [only] = names
  return names.length === 1 && only !== undefined
    ? PART_NAMES[only]
    : `${String(names.length)} parts`
}

/** What the owner is without while these parts are off. */
export const stopEffect = (names: readonly ControlledPart[]): string =>
  names.includes("core")
    ? "No answers, no sync and nothing new for you until you turn it on"
    : "No answers from the model on your Mac until you turn it on"

export type LoginItemState =
  | { kind: "ready"; enabled: boolean }
  | { kind: "unsupported" }
  | { kind: "failed" }

export const loadParts = (
  signal: AbortSignal
): Promise<GateOutcome<GateAdminStack>> =>
  callGate("/admin/stack", validateGateAdminStack, { signal })

export async function loadLoginItem(
  signal: AbortSignal
): Promise<LoginItemState> {
  const login = await callGate("/admin/login-item", validateStackLoginItem, {
    signal,
  })
  if (login.kind === "ok")
    return { kind: "ready", enabled: login.value.enabled }
  return login.kind === "refused" && login.code === "unsupported_platform"
    ? { kind: "unsupported" }
    : { kind: "failed" }
}

export function requestJob(
  verb: StackVerb,
  names: readonly ControlledPart[],
  signal?: AbortSignal
): Promise<GateOutcome<StackJobStatus>> {
  return callGate(`/admin/stack/${verb}`, validateStackJobStatus, {
    method: "POST",
    body: { names: [...names] },
    signal,
  })
}

export function setLoginItem(enabled: boolean) {
  return callGate("/admin/login-item", validateStackLoginItem, {
    method: "POST",
    body: { enabled },
  })
}

const PARTICIPLE: Record<StackVerb, string> = {
  start: "Starting",
  stop: "Stopping",
  restart: "Restarting",
}

/** "Restarting AI on this Mac…" */
export function actingMessage(
  verb: StackVerb,
  names: readonly ControlledPart[]
): string {
  return `${PARTICIPLE[verb]} ${partList(names)}…`
}

/** The parts a verb can act on now: a running one can stop, a stopped one can start. */
export function actable(
  verb: StackVerb,
  processes: readonly StackProcess[]
): ControlledPart[] {
  const from = verb === "start" ? "stopped" : "running"
  return processes.flatMap(({ name, state, controllable }) =>
    controllable && state === from && isControlled(name) ? [name] : []
  )
}

/** On its way up or down, so it is read again soon. */
export const moving = (part: StackProcess): boolean =>
  part.state === "starting" || part.state === "stopping"

/** Core and the model are both off: nothing is answered, read or sent until they are on. */
export const isStopped = (processes: readonly StackProcess[]) =>
  actable("start", processes).length === 2

export const STATE_LABEL: Record<StackProcess["state"], string> = {
  running: "Running",
  starting: "Starting…",
  stopping: "Stopping…",
  stopped: "Off",
  unavailable: "Not set up",
}

/** "All parts are running", or how many are not. */
export function partsLine(processes: readonly StackProcess[]): string {
  const away = processes.filter(({ state }) => state !== "running")
  const [only] = away
  if (only === undefined) return "All parts are running"
  if (away.length > 1) return `${String(away.length)} parts are not running`
  const state = {
    running: "is running",
    starting: "is starting",
    stopping: "is stopping",
    stopped: "is off",
    unavailable: "is not set up",
  }[only.state]
  return `${PART_NAMES[only.name]} ${state}`
}

/** The message for a part the gate would not turn on or off. */
export function jobRefusal(
  verb: StackVerb,
  names: readonly ControlledPart[],
  code: string
): string {
  if (code === "unreachable") return "eido did not answer. Nothing changed."
  if (code === "busy") return "Something else is starting or stopping."
  if (code === "stack_not_running") return "eido is not running on the Mac."
  if (code === "supervisor_unavailable")
    return "eido cannot start or stop its parts right now."
  return `Could not ${verb} ${partList(names)}.`
}

/**
 * The card's title: the worst of what its rows show. Null, the usual title, while everything read
 * so far is well but the parts, the backup or the record are not read yet or could not be.
 */
export function healthTitle(
  setup: GateSetup,
  processes: readonly StackProcess[] | undefined,
  record: { backup?: BackupStatus; chain?: ChainStatus }
): string | null {
  // A part that was never set up is not off: it is one of the things that need a look.
  if (
    setup.mac === "not-answering" ||
    processes?.some(
      ({ state }) => state !== "running" && state !== "unavailable"
    )
  )
    return "Part of eido is off"
  // The doctor knows whether a backup is asked for at all, so only a stale one counts here.
  if (
    setup.problems.some(({ level }) => level === "stop") ||
    record.backup?.status === "stale" ||
    record.chain?.ok === false
  )
    return "eido needs a look"
  const waiting = setup.problems.filter(({ level }) => level === "warn").length
  if (waiting > 0)
    return `eido works, with ${count(waiting, "thing").toLowerCase()} to look at`
  if (processes?.some(({ state }) => state === "unavailable"))
    return "eido needs a look"
  return processes === undefined ||
    record.backup === undefined ||
    record.chain === undefined
    ? null
    : "eido is healthy"
}
