import type { HealthClient } from "@eido/gate"
import type { Fact, Logger } from "@eido/schemas"
import { startSyncTimer } from "../connectors/sync-timer"

// Core's side of the doctor (ADR 0024): what core knows about its own syncs, as codes, sent to the
// gate when it changes and every few minutes so the gate can tell a quiet core from a stopped one.

/** How often core looks whether something changed. */
export const HEALTH_TICK_MS = 30_000
/** The longest core stays quiet; the gate gives up on facts after three times this. */
export const HEALTH_REPORT_MS = 5 * 60_000

/**
 * Sends `facts` when they differ from the last ones the gate took, or are five minutes old. A gate
 * that cannot be reached is told at the next tick, and the log says so once.
 */
export function createHealthReporter(input: {
  client: HealthClient
  facts: () => readonly Fact[]
  log: Logger
  now?: () => number
}): () => Promise<void> {
  const now = input.now ?? Date.now
  let taken: { text: string; at: number } | undefined
  let failing = false
  return async () => {
    const at = now()
    try {
      const facts = input.facts()
      const text = JSON.stringify(facts)
      if (taken?.text === text && at - taken.at < HEALTH_REPORT_MS) return
      await input.client.report(facts)
      taken = { text, at }
      failing = false
    } catch (error) {
      if (!failing)
        input.log("health_report_failed", {
          reason: error instanceof Error ? error.name : "unknown error",
        })
      failing = true
    }
  }
}

export const startHealthReports = (
  report: () => Promise<void>
): ReturnType<typeof startSyncTimer> => startSyncTimer(report, HEALTH_TICK_MS)
