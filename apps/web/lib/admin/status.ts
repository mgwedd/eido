import {
  validateGateAdminStack,
  validateStackDoctorReport,
  validateStackLoginItem,
  validateStackJobStatus,
} from "@eido/schemas"
import type {
  StackDoctorReport,
  StackJobRequest,
  StackJobStatus,
} from "@eido/schemas"
import { callGate } from "@/lib/admin/gate"
import type { GateOutcome } from "@/lib/admin/gate"
import type { BackupStatus, ChainStatus } from "@/lib/settings"

export type StackProcess = StackJobStatus["processes"][number]
export type StackCheck = StackDoctorReport["checks"][number]

/** The parts Start, Stop and Restart can act on: the only two the supervisor controls. */
export type ControlledPart = StackJobRequest["names"][number]
export type StackVerb = "start" | "stop" | "restart"

/** What the owner calls each part. */
export const PART_NAMES: Readonly<Record<StackProcess["name"], string>> = {
  core: "Core",
  gate: "Gate",
  llama: "AI model",
  web: "App",
}

const isControlled = (name: StackProcess["name"]): name is ControlledPart =>
  name === "core" || name === "llama"

/** "Core and AI model" */
export const partList = (names: readonly StackProcess["name"][]): string =>
  names.map((name) => PART_NAMES[name]).join(" and ")

/** What the owner is without while these parts are off. */
export const stopEffect = (names: readonly ControlledPart[]): string =>
  names.includes("core")
    ? "No answers, no sync and nothing new for you until you turn it on"
    : "No answers from the model on your Mac until you turn it on"

export type ChecksState =
  { kind: "ready"; checks: readonly StackCheck[] } | { kind: "failed" }

export type LoginItemState =
  | { kind: "ready"; enabled: boolean }
  | { kind: "unsupported" }
  | { kind: "failed" }

/** What the Status page shows. `down`: the gate answers but the stack supervisor does not. */
export type StatusState =
  | { status: "loading" }
  | { status: "unreachable" }
  | { status: "error" }
  | { status: "down" }
  | {
      status: "ready"
      processes: readonly StackProcess[]
      checks: ChecksState
      loginItem: LoginItemState
    }

export type LoadResult = StatusState | { status: "expired" }

const isDown = (outcome: GateOutcome<unknown>) =>
  outcome.kind === "refused" && outcome.code === "supervisor_unavailable"

/** Reads the stack, then the checks and the login item when the supervisor answers. */
export async function loadStatus(signal?: AbortSignal): Promise<LoadResult> {
  const stack = await callGate("/admin/stack", validateGateAdminStack, {
    signal,
  })
  if (stack.kind === "unreachable") return { status: "unreachable" }
  if (stack.kind === "expired") return { status: "expired" }
  if (stack.kind !== "ok") return { status: "error" }
  if (stack.value.supervisor === "unavailable") return { status: "down" }
  const processes = stack.value.jobs.processes
  const [doctor, login] = await Promise.all([
    callGate("/admin/doctor", validateStackDoctorReport, { signal }),
    callGate("/admin/login-item", validateStackLoginItem, { signal }),
  ])
  if (doctor.kind === "expired" || login.kind === "expired")
    return { status: "expired" }
  if (isDown(doctor) || isDown(login)) return { status: "down" }
  return {
    status: "ready",
    processes,
    checks:
      doctor.kind === "ok"
        ? { kind: "ready", checks: doctor.value.checks }
        : { kind: "failed" },
    loginItem:
      login.kind === "ok"
        ? { kind: "ready", enabled: login.value.enabled }
        : login.kind === "refused" && login.code === "unsupported_platform"
          ? { kind: "unsupported" }
          : { kind: "failed" },
  }
}

/** Re-reads only the stack's processes, for the poll while a job runs. */
export async function loadProcesses(
  signal?: AbortSignal
): Promise<readonly StackProcess[] | undefined> {
  const stack = await callGate("/admin/stack", validateGateAdminStack, {
    signal,
  })
  return stack.kind === "ok" && stack.value.supervisor === "available"
    ? stack.value.jobs.processes
    : undefined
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

/** "Restarting Core and AI model…" */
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

/** "Starting Core and AI model…" while the supervisor reports parts on their way, else undefined. */
export function transitMessage(
  processes: readonly StackProcess[]
): string | undefined {
  const parts = (["starting", "stopping"] as const).flatMap((state) => {
    const names = processes.filter((p) => p.state === state).map((p) => p.name)
    if (names.length === 0) return []
    return [
      `${state === "starting" ? "Starting" : "Stopping"} ${partList(names)}…`,
    ]
  })
  return parts.length === 0 ? undefined : parts.join(" ")
}

/** Core and the model are both off: nothing is answered, read or sent until they are on. */
export const isStopped = (processes: readonly StackProcess[]) =>
  actable("start", processes).length === 2

export const STATE_LABEL: Record<StackProcess["state"], string> = {
  running: "Running",
  starting: "Starting",
  stopping: "Stopping",
  stopped: "Off",
  unavailable: "Unavailable",
}

/** "11 OK · 1 warning · 1 failed", leaving out any count of zero. */
export function checksSummary(checks: readonly StackCheck[]): string {
  const count = (status: StackCheck["status"]) =>
    checks.filter((c) => c.status === status).length
  const ok = count("ok")
  const warn = count("warn")
  const fail = count("fail")
  const parts = [
    ok > 0 ? `${ok} OK` : undefined,
    warn > 0 ? `${warn} ${warn === 1 ? "warning" : "warnings"}` : undefined,
    fail > 0 ? `${fail} failed` : undefined,
  ].filter((part) => part !== undefined)
  return parts.length === 0 ? "No checks" : parts.join(" · ")
}

/** Failures first, then warnings, each in the order the supervisor listed them; OK checks apart. */
export function splitChecks(checks: readonly StackCheck[]): {
  issues: readonly StackCheck[]
  ok: readonly StackCheck[]
} {
  return {
    issues: [
      ...checks.filter((c) => c.status === "fail"),
      ...checks.filter((c) => c.status === "warn"),
    ],
    ok: checks.filter((c) => c.status === "ok"),
  }
}

/** The message for a Start, Stop or Restart the gate refused. */
export function jobRefusal(
  verb: StackVerb,
  names: readonly ControlledPart[],
  code: string
): string {
  if (code === "busy") return "Something else is starting or stopping."
  if (code === "stack_not_running") return "eido's gate is not running."
  if (code === "supervisor_unavailable")
    return "eido cannot start or stop its parts right now."
  return `Could not ${verb} ${partList(names)}.`
}

/**
 * The card's title: the worst of what its rows show. Null, the usual title, while everything read
 * so far is well but the backup or the record is not read yet or could not be.
 */
export function healthTitle(
  status: Extract<StatusState, { status: "ready" }>,
  record: { backup?: BackupStatus; chain?: ChainStatus }
): string | null {
  if (status.processes.some((p) => p.state !== "running"))
    return "Part of eido is off"
  const { checks } = status
  if (
    checks.kind === "failed" ||
    checks.checks.some((check) => check.status === "fail") ||
    (record.backup !== undefined && record.backup.status !== "fresh") ||
    record.chain?.ok === false
  )
    return "eido needs a look"
  const waiting = checks.checks.filter((check) => check.status === "warn")
  if (waiting.length > 0)
    return `eido works, with ${String(waiting.length)} ${waiting.length === 1 ? "thing" : "things"} to look at`
  return record.backup === undefined || record.chain === undefined
    ? null
    : "eido is healthy"
}
