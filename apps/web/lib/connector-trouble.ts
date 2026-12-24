import type { SetupActionView } from "@eido/schemas"
import {
  isSetUp,
  loadConnectors,
  sessionUnavailable,
  type Connector,
  type ConnectorsLoad,
} from "@/lib/connectors"
import { loadSetup, type SetupProblem } from "@/lib/setup/setup"
import { formatTime } from "@/lib/simplefin-sync"

// What is wrong with a connection. The words and the way to fix it are the Mac's own, from the
// problems of the guided setup, so every card says the same. This file only finds the one that
// speaks for a connector.

export type ConnectorTrouble = {
  /** What is wrong and what it means; undefined while the Mac names no cause. */
  why?: string
  /** True when it stays so until the owner acts; false when eido tries again by itself. */
  needsOwner: boolean
  fix?: SetupActionView
  /** When eido tries next: "3:10 PM", with the day when that is not today. */
  nextTry?: string
}

/** The features that go by another name than the gate's connector. */
const FEATURES: Readonly<Record<string, string>> = {
  drive: "google-drive",
  "apple-eventkit": "apple",
}
/** The connection that carries another one: Proton Calendar's invitations come by Proton Mail. */
const CARRIED_BY: Readonly<Record<string, string>> = {
  "proton-calendar": "proton-mail",
}

/** Whether eido can read it now. */
export const connectorWorks = (connector: Connector): boolean =>
  connector.enabled &&
  connector.health === "healthy" &&
  !sessionUnavailable(connector)

const isTrouble = ({ level }: SetupProblem): boolean => level !== "note"

/** The problem that speaks for a connector: one that needs the owner before one that passes. */
export function problemOf(
  name: string,
  problems: readonly SetupProblem[]
): SetupProblem | undefined {
  const feature = FEATURES[name] ?? name
  const own = problems.filter((problem) => problem.feature === feature)
  const passing = own.find(({ check }) => check === `${feature}.connection`)
  const carrier = CARRIED_BY[name]
  return (
    own.find(isTrouble) ??
    passing ??
    (carrier === undefined ? undefined : problemOf(carrier, problems))
  )
}

function nextTryOf(connector: Connector, now: Date): string | undefined {
  const iso = connector.nextAttemptAt
  if (!connector.enabled || iso === undefined) return undefined
  const next = new Date(iso)
  if (next.getTime() <= now.getTime()) return undefined
  if (next.toDateString() === now.toDateString()) return formatTime(iso)
  const day = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
  }).format(next)
  return `${day}, ${formatTime(iso)}`
}

const told = ({ says, means }: SetupProblem): string =>
  means === undefined ? says : `${says} ${means}`

/**
 * What is wrong with a connector. Null when it works and nothing waits, and when it is not
 * connected at all: that is a choice, not a problem.
 */
export function connectorTrouble(
  connector: Connector,
  problems: readonly SetupProblem[],
  now: Date
): ConnectorTrouble | null {
  if (!isSetUp(connector)) return null
  const works = connectorWorks(connector)
  const problem = problemOf(connector.name, problems)
  // Of a connection that works, only what the owner has to settle is worth a line here.
  if (works && (problem === undefined || !isTrouble(problem))) return null
  const nextTry = works ? undefined : nextTryOf(connector, now)
  return {
    needsOwner:
      problem === undefined
        ? !connector.enabled || sessionUnavailable(connector)
        : isTrouble(problem),
    ...(problem === undefined ? {} : { why: told(problem) }),
    ...(problem?.fix === undefined ? {} : { fix: problem.fix }),
    ...(nextTry === undefined ? {} : { nextTry }),
  }
}

/** The gate's problems, or none while it does not give them: the connections still show then. */
export async function loadProblems(
  signal: AbortSignal
): Promise<readonly SetupProblem[]> {
  try {
    const outcome = await loadSetup(signal)
    return outcome.kind === "ok" ? outcome.value.problems : []
  } catch {
    // Ended by the caller, who does not look at the answer any more.
    return []
  }
}

/** What is wrong with one connector right now, after an attempt that did not work. */
export async function whyNow(name: string): Promise<string | undefined> {
  const problems = await loadProblems(new AbortController().signal)
  return problemOf(name, problems)?.says
}

export type ConnectorStandings =
  | (Extract<ConnectorsLoad, { status: "ready" }> & {
      problems: readonly SetupProblem[]
    })
  | Exclude<ConnectorsLoad, { status: "ready" }>

/** The connectors with what the Mac says is wrong with them. */
export async function loadStandings(
  signal: AbortSignal
): Promise<ConnectorStandings> {
  const [connectors, problems] = await Promise.all([
    loadConnectors(signal),
    loadProblems(signal),
  ])
  return connectors.status === "ready"
    ? { ...connectors, problems }
    : connectors
}

/** The one line that stands for every connector the Mac could not reach. */
export const MAC_OFFLINE =
  "Your Mac is offline. eido catches up by itself when it is back."

/** Whether the line above says it for this connector, so its own reason is left out. */
export const unreachable = (connector: Connector): boolean =>
  connector.enabled && connector.lastError === "unreachable"

/** Connectors that reach the same place: one that is away says nothing about the Mac's internet. */
const SHARED_SERVICE: Readonly<Record<string, string>> = {
  drive: "gmail",
  "proton-calendar": "proton-mail",
}

/**
 * Whether the Mac itself has no internet, and not one service: it could not reach two of them.
 * Gmail is read every few minutes, so when it works the others' failures are older than that.
 */
export function macOffline(connectors: readonly Connector[]): boolean {
  const services = new Set(
    connectors
      .filter(unreachable)
      .map(({ name }) => SHARED_SERVICE[name] ?? name)
  )
  return (
    services.size > 1 &&
    !connectors.some(
      ({ name, enabled, health }) =>
        name === "gmail" && enabled && health === "healthy"
    )
  )
}
