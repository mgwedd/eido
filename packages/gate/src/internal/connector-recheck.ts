import type { DatabaseSync } from "node:sqlite"
import { validateIntent } from "@eido/schemas"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import { recordProbeOutcome, runProbe } from "./connector-connect"
import type { ConnectorProbes } from "./connector-connect"
import { beginConnectorRead } from "./connector-health"
import { intentBindings } from "./connectors"

// The executor refuses every write while its connector's breaker is open, and only a read that
// succeeds closes it. After the Mac was offline that read may be minutes away, so an approval
// signed just after it came back would be refused. This makes the read the breaker is already due,
// before the write the owner just approved. It changes no rule: the wait after a failure, the one
// read at a time and the executor's own check right before it sends all stay as they are.

/** How long an approval waits for the read; after that the write meets the breaker as it is. */
export const RECHECK_WAIT_MS = 10_000

/** The one enabled, pinned connector the executor would send this intent to, if there is one. */
function connectorFor(db: DatabaseSync, intentId: string): string | undefined {
  const row = db
    .prepare("SELECT payload_json FROM intents WHERE id = ?")
    .get(intentId)
  if (row === undefined) return undefined
  const checked = validateIntent(JSON.parse(String(row["payload_json"])))
  if (!checked.ok) return undefined
  const intent = checked.value
  const bindings = intentBindings(db, intent.kind).filter(
    (binding) =>
      !("connector" in intent) || binding.connector === intent.connector
  )
  return bindings.length === 1 ? bindings[0]?.connector : undefined
}

/**
 * Runs the connector's read probe once when its breaker is open and its next attempt is due, and
 * records what it saw, as the read of a sync would. Does nothing for a connector that is not open,
 * is off, is still waiting after a failure, or is being read by someone else. It never throws and
 * waits at most `waitMs`; a slower answer is still recorded when it comes.
 */
export async function recheckOpenConnector(
  options: {
    db: DatabaseSync
    probes: ConnectorProbes
    now: () => number
    waitMs?: number
  },
  intentId: string
): Promise<void> {
  const { db, probes, now } = options
  let checked: Promise<void>
  try {
    const name = connectorFor(db, intentId)
    const probe = name === undefined ? undefined : probes[name]
    if (name === undefined || probe === undefined) return
    const attempt = beginConnectorRead(db, name, now())
    if (!attempt.probe) return
    checked = runProbe(probe).then((outcome) => {
      recordProbeOutcome(db, name, attempt, outcome, now())
      append(db, {
        actor: "system",
        action: "connector.rechecked",
        target: name,
        detailHash: payloadHash({ outcome }),
      })
    })
  } catch {
    // Whatever stopped the check, the executor meets the same state and gives the reason.
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    checked.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, options.waitMs ?? RECHECK_WAIT_MS)
    }),
  ])
  clearTimeout(timer)
}
