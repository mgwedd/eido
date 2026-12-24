import {
  validateGateAdminStack,
  validateStackJobStatus,
  type GateAdminStack,
} from "@eido/schemas"
import type { StackProcess, StackVerb } from "@/lib/admin/status"
import { callGate, type GateOutcome } from "@/lib/admin/gate"
import { callElevated, type ElevatedResult } from "@/lib/owner-settings"

// The parts of eido that run on the Mac, by what they do for the person. Only the two the
// supervisor controls can be started and stopped: stopping the gate or the web server would take
// away the page the button is on.

export const loadParts = (
  signal: AbortSignal
): Promise<GateOutcome<GateAdminStack>> =>
  callGate("/admin/stack", validateGateAdminStack, { signal })

export const PART_NAME: Record<StackProcess["name"], string> = {
  gate: "Approvals and sign-in",
  web: "This app",
  core: "Mail, calendar and files",
  llama: "AI model",
}

const ORDER = ["gate", "web", "core", "llama"] as const

export const inOrder = (processes: readonly StackProcess[]): StackProcess[] =>
  ORDER.flatMap((name) => processes.filter((part) => part.name === name))

export const moving = (part: StackProcess): boolean =>
  part.state === "starting" || part.state === "stopping"

/** What can be asked of a part as it is now. */
export function verbsFor(part: StackProcess): readonly StackVerb[] {
  if (!part.controllable) return []
  if (part.state === "running") return ["restart", "stop"]
  return part.state === "stopped" ? ["start"] : []
}

export const askPart = (
  verb: StackVerb,
  name: StackProcess["name"]
): Promise<ElevatedResult<unknown>> =>
  callElevated(`/admin/stack/${verb}`, validateStackJobStatus, {
    names: [name],
  })

/** "All parts run", or how many do not. */
export function partsLine(processes: readonly StackProcess[]): string {
  const away = processes.filter(({ state }) => state !== "running")
  const [only] = away
  if (only === undefined) return "All parts are running"
  if (away.length > 1) return `${String(away.length)} parts are not running`
  const state = {
    starting: "is starting",
    stopping: "is stopping",
    stopped: "is stopped",
    unavailable: "is not running",
    running: "is running",
  }[only.state]
  return `${PART_NAME[only.name]} ${state}`
}
