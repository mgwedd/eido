import { validateGateAssistantSources } from "@eido/schemas"
import type { GateAssistantSource } from "@eido/schemas"
import type { AssistantWork } from "./work"
import { WorkUnavailable } from "./work"

// The part of `connector_health` that core knows (#1477): how far it has read each source. Times
// only. Core is asked for no longer than SOURCES_TIMEOUT_MS, and not at all when it is not
// there: the rest of the status is the gate's own and never waits for it.

export const SOURCES_TIMEOUT_MS = 5_000

/** How far core has read one connector; `syncing` while it is still behind. */
export type SourceTimes = { syncing: boolean; lastSyncedAt?: string }

/** The one that is further behind, for a connector that core reads in more than one part. */
function behind(a: SourceTimes, b: GateAssistantSource): SourceTimes {
  const at =
    a.lastSyncedAt === undefined || b.lastSyncedAt === undefined
      ? undefined
      : Date.parse(a.lastSyncedAt) <= Date.parse(b.lastSyncedAt)
        ? a.lastSyncedAt
        : b.lastSyncedAt
  return {
    syncing: a.syncing || b.syncing,
    ...(at === undefined ? {} : { lastSyncedAt: at }),
  }
}

/** By connector name, or undefined when core did not say. */
export async function sourceTimes(
  work: AssistantWork | undefined
): Promise<ReadonlyMap<string, SourceTimes> | undefined> {
  let body: unknown
  try {
    body = await work?.ask(
      { kind: "sources" },
      { timeoutMs: SOURCES_TIMEOUT_MS, unlessAway: true }
    )
  } catch (error) {
    if (error instanceof WorkUnavailable) return undefined
    throw error
  }
  const answer = validateGateAssistantSources(body)
  if (!answer.ok) return undefined
  const times = new Map<string, SourceTimes>()
  for (const source of answer.value.sources) {
    const { connector, syncing, lastSyncedAt } = source
    const known = times.get(connector)
    times.set(
      connector,
      known === undefined
        ? { syncing, ...(lastSyncedAt === undefined ? {} : { lastSyncedAt }) }
        : behind(known, source)
    )
  }
  return times
}
