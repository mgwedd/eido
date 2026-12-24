import {
  CONNECTOR_CATALOG,
  connectorAnchor,
  disabledByDrift,
  displayName,
  isSetUp,
  sessionUnavailable,
  type Connector,
} from "@/lib/connectors"
import { formatTime } from "@/lib/simplefin-sync"

/** Why a connector is not working, in plain words, with the one step that fixes it. */
export type ConnectorProblem = {
  why: string
  step: string
  /** Where the step is done, when the web app has the control for it. */
  href?: string
  /** The link's words; set with `href`. */
  linkLabel?: string
  /** True when it stays broken until the owner acts; false when Eido tries again by itself. */
  needsOwner: boolean
}

/** Who answers for a connector: Gmail and Drive are both Google, both Proton rows are Bridge. */
const SERVICES: Readonly<Record<string, string>> = {
  gmail: "Google",
  drive: "Google",
  "proton-mail": "Proton Bridge",
  "proton-calendar": "Proton Bridge",
  files: "The folder reader",
  messages: "The Messages reader",
}

const serviceOf = (name: string) => SERVICES[name] ?? displayName(name)
const isBridge = (name: string) => SERVICES[name] === "Proton Bridge"

/** The connector's card on Admin, where it is signed in again; nothing for one set up on the Mac only. */
function reconnect(
  name: string,
  linkLabel: string
): Pick<ConnectorProblem, "href" | "linkLabel"> {
  const href = CONNECTOR_CATALOG.find((entry) => entry.id === name)?.setup?.href
  return href === undefined ? {} : { href, linkLabel }
}

/** The gate got a refusal and turned the connector off: only a new sign-in or permission helps. */
function accessRefused(name: string): ConnectorProblem {
  if (name === "messages")
    return {
      why: "The Messages reader is not allowed to read your messages.",
      step: "Allow the Messages reader Full Disk Access on the Mac, then run “pnpm stack:gate connect messages” there.",
      ...reconnect(name, "Set up"),
      needsOwner: true,
    }
  if (name === "apple-eventkit")
    return {
      why: "The Mac does not let Eido read Calendar and Reminders.",
      step: "Allow Eido Helper in Privacy & Security on the Mac, then reconnect.",
      ...reconnect(name, "Reconnect"),
      needsOwner: true,
    }
  if (name === "things")
    return {
      why: "The Mac does not let Eido use Things.",
      step: "On the Mac, open System Settings > Privacy & Security > Automation and turn on Things under “node”, the program that runs Eido. Then reconnect.",
      ...reconnect(name, "Reconnect"),
      needsOwner: true,
    }
  if (name === "simplefin")
    return {
      why: "SimpleFIN refused Eido's access.",
      step: "Add a new setup token.",
      ...reconnect(name, "Reconnect"),
      needsOwner: true,
    }
  if (isBridge(name))
    return {
      why: "Proton Bridge refused the password.",
      step: "Enter the Bridge password again.",
      ...reconnect(name, "Reconnect"),
      needsOwner: true,
    }
  return {
    why: `${serviceOf(name)} refused Eido's access.`,
    step: "Sign in again.",
    ...reconnect(name, "Reconnect"),
    needsOwner: true,
  }
}

function changed(name: string, drift: NonNullable<Connector["drift"]>) {
  // A pin older than Eido's own copy is recorded as an empty list: a host, route or limit moved.
  const updated = drift.added.length === 0 && drift.removed.length === 0
  return {
    why: updated
      ? `An Eido update changed how it reads ${displayName(name)}.`
      : `What ${displayName(name)} can do changed since you approved it.`,
    step: "Review the change to turn it back on.",
    href: `/connectors#${connectorAnchor(name)}`,
    linkLabel: "Review",
    needsOwner: true,
  }
}

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString()

/** "Eido tries again at 3:10 PM.", with the date when that is not today. */
function retries(iso: string | undefined, now: Date): string {
  if (iso === undefined) return "Eido tries again by itself."
  const next = new Date(iso)
  if (next.getTime() <= now.getTime())
    return "Eido tries again on its next check."
  if (sameDay(next, now)) return `Eido tries again at ${formatTime(iso)}.`
  const day = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
  }).format(next)
  return `Eido tries again on ${day} at ${formatTime(iso)}.`
}

/** The gate's failure code for a connector, as a sentence. */
export function failureWhy(name: string, code: string | undefined): string {
  const service = serviceOf(name)
  if (code === "unreachable") return `The Mac could not reach ${service}.`
  if (code === "auth_failed") return accessRefused(name).why
  if (code === "Daily limit")
    return `Eido used up today's ${displayName(name)} reads.`
  if (code === "payment_required")
    return `${service} needs a payment before it answers.`
  if (code === "rate_limited") return `${service} asked Eido to slow down.`
  if (code === "not_open") return `${service} is not open on the Mac.`
  if (code === "timeout" && name === "things")
    return "Things took too long to answer."
  if (code === "unavailable") return `${service} is not working right now.`
  return `${service} did not answer.`
}

/**
 * Things is an app on the Mac that answers one question at a time. A slow answer now and then is a
 * long list. When it has never answered, or not once in the last reads, something on the Mac's
 * screen is usually in the way: a window in Things, or macOS asking whether Eido may use it. Eido
 * cannot see which.
 */
function thingsFailing(
  connector: Connector,
  why: string,
  retry: string
): ConnectorProblem | null {
  const stuck = connector.health === "open"
  if (connector.lastError === "not_open")
    return { why, step: `Open it there. ${retry}`, needsOwner: stuck }
  if (connector.lastError !== "timeout") return null
  if (stuck || connector.lastSuccessAt === undefined)
    return {
      why: "Things is not answering.",
      step: `Look at the Mac's screen. If macOS asks whether “node” may control Things, allow it. If Things is showing a message, close it. ${retry}`,
      needsOwner: true,
    }
  return {
    why,
    step: `That can happen with long lists. ${retry}`,
    needsOwner: false,
  }
}

/** A connector that is on but failing: Eido retries, and says when. */
function failing(connector: Connector, now: Date): ConnectorProblem {
  const { name, lastError } = connector
  const why = failureWhy(name, lastError)
  const step = retries(connector.nextAttemptAt, now)
  if (lastError === "Daily limit")
    return { why, step: "It reads again after midnight.", needsOwner: false }
  if (lastError === "payment_required")
    return {
      why,
      step: `Check your ${serviceOf(name)} account. ${step}`,
      needsOwner: true,
    }
  if (lastError === "unreachable")
    return {
      why,
      step: `If this lasts, check the Mac's internet connection. ${step}`,
      needsOwner: false,
    }
  if (name === "things") {
    const problem = thingsFailing(connector, why, step)
    if (problem !== null) return problem
  }
  // Bridge is an app on the Mac: when it keeps not answering, it is closed or signed out. The gate
  // tries one that refuses the connection again every minute.
  if (isBridge(name) && connector.health === "open")
    return {
      why: "Proton Bridge is not answering.",
      step:
        lastError === "handshake_failed"
          ? "Open Proton Mail Bridge on the Mac. Eido connects again within about a minute."
          : `Check that Proton Mail Bridge is running on the Mac. ${step}`,
      needsOwner: true,
    }
  return { why, step, needsOwner: false }
}

/**
 * The one rule for what is wrong with a connector; Today, Connectors and Admin all show it. Null
 * when it works, and when it is not connected at all: that is a choice, not a problem.
 */
export function connectorProblem(
  connector: Connector,
  now: Date
): ConnectorProblem | null {
  const { name } = connector
  if (!isSetUp(connector)) return null
  if (disabledByDrift(connector)) return changed(name, connector.drift)
  if (!connector.enabled)
    return connector.lastError === "auth_failed"
      ? accessRefused(name)
      : {
          why: `Eido turned ${displayName(name)} off.`,
          step: "It stays off until its access is approved again.",
          needsOwner: false,
        }
  if (sessionUnavailable(connector))
    return name === "messages"
      ? {
          why: "The Messages reader is not running on the Mac.",
          step: "It starts when you sign in on the Mac.",
          ...reconnect(name, "Set up"),
          needsOwner: true,
        }
      : {
          why: "Your Mac is signed out.",
          step: "Sign in on the Mac.",
          needsOwner: true,
        }
  return connector.health === "healthy" ? null : failing(connector, now)
}

/** The one line that stands for every connector the Mac could not reach. */
export const MAC_OFFLINE =
  "Your Mac is offline. Eido catches up by itself when it is back."

/** Whether the line above says it for this connector, so its own reason is left out. */
export const unreachable = (connector: Connector): boolean =>
  connector.enabled && connector.lastError === "unreachable"

/**
 * Whether the Mac itself has no internet, and not one service: it could not reach two of them.
 * Gmail is read every few minutes, so when it works the others' failures are older than that.
 */
export function macOffline(connectors: readonly Connector[]): boolean {
  const services = new Set(
    connectors.filter(unreachable).map(({ name }) => serviceOf(name))
  )
  return (
    services.size > 1 &&
    !connectors.some(
      ({ name, enabled, health }) =>
        name === "gmail" && enabled && health === "healthy"
    )
  )
}

export type ConnectorNotice = { text: string; href: string; linkLabel: string }

/**
 * The one line Today shows on a phone when a connector needs the owner. Connectors stopped by the
 * same thing (both Proton rows, everything behind a signed-out Mac) count once; with several
 * different problems the line names them and leads to the list.
 */
export function connectorNotice(
  connectors: readonly Connector[],
  now: Date
): ConnectorNotice | null {
  const waiting = connectors.flatMap((connector) => {
    const problem = connectorProblem(connector, now)
    return problem?.needsOwner === true
      ? [{ name: displayName(connector.name), problem }]
      : []
  })
  const first = waiting[0]
  if (first === undefined) return null
  const all = { href: "/connectors", linkLabel: "Open connectors" }
  const { why, step, href, linkLabel } = first.problem
  if (
    waiting.every(({ problem }) => problem.why === why && problem.href === href)
  )
    return {
      text: `${why} ${step}`,
      ...(href === undefined || linkLabel === undefined
        ? all
        : { href, linkLabel }),
    }
  const names = waiting.map(({ name }) => name)
  return {
    text: `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""} need you.`,
    ...all,
  }
}
