import { loadAudit, type AuditEntry, type AuditLoad } from "@/lib/activity"

/** How many automatic actions the Today card shows. */
const DONE_LIMIT = 3

/** Reads the automatic changes that can be undone or were, however long ago they happened. */
export function loadDoneAutomatically(signal: AbortSignal): Promise<AuditLoad> {
  return loadAudit(signal, { view: "automatic" })
}

/**
 * The latest automatic actions that can be undone or already were. Entries come newest
 * first from the gate. A gate from before the `automatic` view sends every row, so the rows
 * that are not "done for you" (access events, for example) are left out here too.
 */
export function selectDoneAutomatically(
  entries: readonly AuditEntry[],
  limit: number = DONE_LIMIT
): AuditEntry[] {
  return entries
    .filter((entry) => entry.displayActor === "auto" && entry.undo !== "none")
    .slice(0, limit)
}
