import {
  validateGateAdminStack,
  validateStackJobStatus,
  type GateAdminStack,
  type StackJobStatus,
} from "@eido/schemas"
import { callGate, type GateOutcome } from "@/lib/admin/gate"
import { callElevated, type ElevatedResult } from "@/lib/owner-settings"

// The parts of eido that run on the Mac, by what they do for the person. Only the two the
// supervisor controls can be started and stopped: stopping the gate or the web server would take
// away the page the button is on.

export type Part = StackJobStatus["processes"][number]
export type PartVerb = "start" | "stop" | "restart"

export const loadParts = (
  signal: AbortSignal
): Promise<GateOutcome<GateAdminStack>> =>
  callGate("/admin/stack", validateGateAdminStack, { signal })

export const PART_NAME: Record<Part["name"], string> = {
  gate: "Approvals and sign-in",
  web: "This app",
  core: "Mail, calendar and files",
  llama: "AI on this Mac",
}

const ORDER = ["gate", "web", "core", "llama"] as const

export const inOrder = (processes: readonly Part[]): Part[] =>
  ORDER.flatMap((name) => processes.filter((part) => part.name === name))

export const moving = (part: Part): boolean =>
  part.state === "starting" || part.state === "stopping"

/** What can be asked of a part as it is now. */
export function verbsFor(part: Part): readonly PartVerb[] {
  if (!part.controllable) return []
  if (part.state === "running") return ["restart", "stop"]
  return part.state === "stopped" ? ["start"] : []
}

export const askPart = (
  verb: PartVerb,
  name: Part["name"]
): Promise<ElevatedResult<unknown>> =>
  callElevated(`/admin/stack/${verb}`, validateStackJobStatus, {
    names: [name],
  })

/** "All parts run", or how many do not. */
export function partsLine(processes: readonly Part[]): string {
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
