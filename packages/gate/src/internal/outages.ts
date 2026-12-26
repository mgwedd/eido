import type { DatabaseSync } from "node:sqlite"
import { uptime as macUptime } from "node:os"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import type { Log } from "./http"

// Knows when eido was away, and why (#1477), so a remote assistant can be told that it may have
// missed something. Each minute the gate writes down that it is awake. A gap in that is an outage:
// found at the next start when the gate was not running, and at the next tick when the Mac slept.
// The link to the relay is the agent's to know (assistant/agent.ts), which says when it breaks.

const EVERY_MS = 60_000
/** A shorter gap is a restart, an update or a busy minute, not an outage. */
export const OUTAGE_MS = 180_000
const KEPT = 100

export type OutageReason =
  "stopped" | "mac_restarted" | "crashed" | "mac_asleep" | "relay_unreachable"

type Gap = { from: number; to: number; reason: OutageReason }

export type OutageWatch = {
  /** The agent's word that the relay answers, or no longer does. */
  relay: (up: boolean) => void
  /** Writes down that the gate stopped on purpose, and ends the timer. */
  stop: () => void
}

const iso = (ms: number): string => new Date(ms).toISOString()

function newest(db: DatabaseSync) {
  return db
    .prepare(
      "SELECT id, started_at, ended_at, reason FROM outages ORDER BY id DESC LIMIT 1"
    )
    .get()
}

/** The outage that ended last, or undefined when none is known. */
export function lastOutage(
  db: DatabaseSync
): { from: string; to: string; reason: string } | undefined {
  const row = newest(db)
  return row === undefined
    ? undefined
    : {
        from: String(row["started_at"]),
        to: String(row["ended_at"]),
        reason: String(row["reason"]),
      }
}

function record(db: DatabaseSync, { from, to, reason }: Gap): void {
  const last = newest(db)
  // A sleeping Mac wakes for a moment now and then. That does not make two outages of one.
  if (last?.["reason"] === reason && last["ended_at"] === iso(from)) {
    db.prepare("UPDATE outages SET ended_at = ? WHERE id = ?").run(
      iso(to),
      last["id"] ?? null
    )
    return
  }
  db.prepare(
    "INSERT INTO outages (started_at, ended_at, reason) VALUES (?, ?, ?)"
  ).run(iso(from), iso(to), reason)
  db.prepare(
    "DELETE FROM outages WHERE id NOT IN (SELECT id FROM outages ORDER BY id DESC LIMIT ?)"
  ).run(KEPT)
  append(db, {
    actor: "gate",
    action: `outage.${reason}`,
    target: "gate",
    detailHash: payloadHash({ from: iso(from), to: iso(to), reason }),
  })
}

/** Why the gate was not running since it last wrote that it was awake. */
function whyAway(
  stopped: boolean,
  from: number,
  bootedAt: number
): OutageReason {
  if (stopped) return "stopped"
  return bootedAt > from ? "mac_restarted" : "crashed"
}

/** Starts with a look at how long the gate was away. A write that fails is tried again at the next. */
export function startOutageWatch({
  db,
  now,
  uptime = macUptime,
  everyMs = EVERY_MS,
  log,
}: {
  db: DatabaseSync
  now: () => number
  /** Seconds since the Mac started. */
  uptime?: () => number
  everyMs?: number
  log: Log
}): OutageWatch {
  let unsaved: Gap[] = []
  let awakeAt = now()
  let relayLostAt: number | undefined
  let over = false

  const save = (stopped: boolean): void => {
    try {
      db.exec("BEGIN IMMEDIATE")
      try {
        for (const gap of unsaved) record(db, gap)
        db.prepare(
          `INSERT INTO gate_awake (id, at, stopped) VALUES (1, ?, ?)
           ON CONFLICT (id) DO UPDATE SET at = excluded.at, stopped = excluded.stopped`
        ).run(iso(awakeAt), stopped ? 1 : 0)
        db.exec("COMMIT")
        unsaved = []
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    } catch {
      log("outage_watch_failed")
    }
  }

  /** Keeps the gap when it is long enough to be an outage. */
  const gap = (from: number, to: number, reason: OutageReason): boolean => {
    if (!(to - from > OUTAGE_MS)) return false
    unsaved.push({ from, to, reason })
    return true
  }

  /** Moves on to now. The timer cannot be late by minutes unless the Mac slept. */
  const wake = (): void => {
    const at = now()
    // The relay could not be reached from a sleeping Mac either: that is one outage, not two.
    if (gap(awakeAt, at, "mac_asleep") && relayLostAt !== undefined)
      relayLostAt = at
    awakeAt = at
  }

  const relayBack = (): void => {
    if (relayLostAt !== undefined)
      gap(relayLostAt, awakeAt, "relay_unreachable")
    relayLostAt = undefined
  }

  try {
    const last = db
      .prepare("SELECT at, stopped FROM gate_awake WHERE id = 1")
      .get()
    if (last !== undefined) {
      const from = Date.parse(String(last["at"]))
      const bootedAt = awakeAt - uptime() * 1000
      gap(from, awakeAt, whyAway(last["stopped"] === 1, from, bootedAt))
    }
  } catch {
    log("outage_watch_failed")
  }
  save(false)

  const timer = setInterval(() => {
    wake()
    save(false)
  }, everyMs)
  timer.unref()

  return {
    relay: (up) => {
      if (over) return
      wake()
      if (up) relayBack()
      else relayLostAt ??= awakeAt
      save(false)
    },
    stop: () => {
      if (over) return
      over = true
      clearInterval(timer)
      wake()
      relayBack()
      save(true)
    },
  }
}
