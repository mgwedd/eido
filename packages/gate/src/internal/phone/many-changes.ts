import type { DatabaseSync } from "node:sqlite"
import { KIND_ACCESS } from "@eido/schemas"
import type { AccessArea } from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { partyOf } from "../intents"
import { RUN_GAP_MS, runFinder } from "./activity-runs"
import { CHANGE_QUERY } from "./pages"

// Nothing holds back a party that the owner's rules let work without asking (ADR 0023). When it
// changes very much very fast they are told, once for each run in Activity, where Undo and Stop are.

/** So many changes nobody was asked about, within so long, in one run. */
export const MANY = 100
export const MANY_WITHIN_MS = 10 * 60_000
/** The row an alert leaves; its target is the party. */
const ACTION = "changes.many"

export type ManyChanges = {
  party: string
  /** Where all of them were made, when that is one area. */
  area?: AccessArea
  /** The run, as `GET /audit` names it. */
  run: string
}

const MADE = `SELECT e.audit_seq AS seq, e.intent_id AS id, a.ts, i.kind, i.tier
  FROM executions e CROSS JOIN audit_log a ON a.seq = e.audit_seq
  JOIN intents i ON i.id = e.intent_id`

type Made = { seq: number; at: number; area?: AccessArea; unasked: boolean }

const areaOf = (kind: string): AccessArea | undefined =>
  Object.entries(KIND_ACCESS).find(([own]) => own === kind)?.[1].area

/** `party`'s changes from a place in the log back to where it last paused, newest first. */
function* backThrough(
  db: DatabaseSync,
  party: string,
  { seq, at }: Pick<Made, "seq" | "at">
): Generator<Made> {
  let last = at
  const rows = db
    .prepare(`${MADE} WHERE e.audit_seq <= ? ORDER BY e.audit_seq DESC`)
    .iterate(seq)
  for (const row of rows) {
    const made = Date.parse(String(row["ts"]))
    if (last - made > RUN_GAP_MS) return
    if (partyOf(db, String(row["id"])) !== party) continue
    const area = areaOf(String(row["kind"]))
    yield {
      seq: Number(row["seq"]),
      at: made,
      unasked: row["tier"] === "auto",
      ...(area === undefined ? {} : { area }),
    }
    last = made
  }
}

/** Whether the owner was told of this run already. The log says so, also after a restart. */
function toldOf(
  db: DatabaseSync,
  party: string,
  change: Pick<Made, "seq" | "at">
): boolean {
  const alert = db
    .prepare(
      `SELECT max(seq) AS seq FROM audit_log WHERE action = '${ACTION}' AND target = ?`
    )
    .get(party)?.["seq"]
  if (typeof alert !== "number") return false
  for (const { seq } of backThrough(db, party, change))
    if (seq < alert) return true
  return false
}

/**
 * Says of each change that ran without asking whether it is the one that makes them many. Call it
 * once a change is made; the run it names is not named again.
 */
export function manyChanges(
  db: DatabaseSync
): (intentId: string) => ManyChanges | undefined {
  /** When each party made its last change in a run the owner was told of. */
  const told = new Map<string, number>()
  return (intentId) => {
    const row = db.prepare(`${MADE} WHERE e.intent_id = ?`).get(intentId)
    if (row === undefined || row["tier"] !== "auto") return undefined
    const change = {
      seq: Number(row["seq"]),
      at: Date.parse(String(row["ts"])),
    }
    const party = partyOf(db, intentId)
    const last = told.get(party)
    if (last !== undefined && change.at - last <= RUN_GAP_MS) {
      told.set(party, change.at)
      return undefined
    }
    told.delete(party)
    const areas = new Set<AccessArea | undefined>()
    let count = 0
    for (const { at, area, unasked } of backThrough(db, party, change)) {
      if (change.at - at > MANY_WITHIN_MS) return undefined
      if (!unasked) continue
      areas.add(area)
      if (++count === MANY) break
    }
    if (count < MANY) return undefined
    told.set(party, change.at)
    if (toldOf(db, party, change)) return undefined
    const run = runFinder(db, CHANGE_QUERY).runOf(change.seq)?.id ?? intentId
    append(db, {
      actor: "gate",
      action: ACTION,
      target: party,
      detailHash: payloadHash({ party, run, changes: MANY }),
    })
    const [area] = areas
    return {
      party,
      run,
      ...(areas.size === 1 && area !== undefined ? { area } : {}),
    }
  }
}
