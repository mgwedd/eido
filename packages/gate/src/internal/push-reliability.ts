import type { DatabaseSync } from "node:sqlite"
import { atomically } from "./transaction"

/** The Web Push TTL the sender sets: the push service drops a message it has not delivered by then. */
export const PUSH_TTL_MS = 60_000
/** Delivered inside this window counts as on time (decision of 2026-11-25 on #40). */
export const ON_TIME_MS = 60_000
/** The decision's minimum number of sends before the measurement can pass or fail. */
export const MIN_SENDS = 20
/** The decision's share of sends that must be delivered on time. */
export const ON_TIME_SHARE = 0.95
/**
 * A probe without a receipt counts as never arrived only once the device uploaded its receipts
 * this long after the probe was sent: past the TTL, plus a minute for the upload to follow.
 */
export const MISSING_AFTER_MS = PUSH_TTL_MS + 60_000

export type ProbeRecord = {
  id: string
  subscriptionId: string
  sentAt: number
  outcome: string
  status: number | undefined
}

export type PushReceipt = { probe: string; receivedAt: number }

export type PushReliability = {
  /** Probes the push service accepted with a 2xx status. Only these can be missing or late. */
  accepted: number
  /** Accepted probes the device logged within 60 s of the send, on the gate's clock. */
  onTime: number
  /** Accepted probes the device logged later than that. */
  late: number
  /** Accepted probes no receipt exists for, although the device uploaded well after the send. */
  missing: number
  /** Accepted probes with no receipt where no later upload can yet say whether one is missing. */
  awaitingUpload: number
  /** Probes the push service refused, or that never reached it. */
  notAccepted: number
  /** Largest latency among logged probes, milliseconds; undefined with none logged. */
  maxLatencyMs: number | undefined
  /** `pass`, `fail`, or `insufficient` while a verdict cannot be reached yet. */
  verdict: "pass" | "fail" | "insufficient"
}

/** Stores one probe send. The push service's status is kept as sent, with no interpretation. */
export function recordProbe(db: DatabaseSync, probe: ProbeRecord): void {
  db.prepare(
    "INSERT INTO push_probes (id, subscription_id, sent_at, outcome, status) VALUES (?, ?, ?, ?, ?)"
  ).run(
    probe.id,
    probe.subscriptionId,
    probe.sentAt,
    probe.outcome,
    probe.status ?? null
  )
}

/**
 * Stores the receipts a device uploaded. Each `receivedAt` is on the device's clock, so it is
 * moved to the gate's clock by the offset between the two at upload time (`gateNow` minus
 * `deviceNow`). That offset is exact when the clocks agree on rate and the request is
 * instant; its error is the request's one-way delay, small next to the 60 s window. Receipts
 * for unknown probes are ignored, and a probe keeps the first receipt it got.
 */
export function recordReceipts(
  db: DatabaseSync,
  upload: { deviceNow: number; receipts: readonly PushReceipt[] },
  gateNow: number
): void {
  const offset = gateNow - upload.deviceNow
  const stamp = db.prepare(
    "UPDATE push_probes SET received_at = ? WHERE id = ? AND received_at IS NULL"
  )
  atomically(db, () => {
    for (const receipt of upload.receipts)
      stamp.run(receipt.receivedAt + offset, receipt.probe)
    db.prepare(
      "UPDATE push_state SET receipts_uploaded_at = ? WHERE singleton = 1"
    ).run(gateNow)
  })
}

function accepted(status: number | null): boolean {
  return status !== null && status >= 200 && status < 300
}

/** Scores the recorded probes against the thresholds of the 2026-11-25 decision on #40. */
export function pushReliability(db: DatabaseSync): PushReliability {
  const uploaded = db
    .prepare(
      "SELECT receipts_uploaded_at AS at FROM push_state WHERE singleton = 1"
    )
    .get()?.["at"]
  const lastUpload = typeof uploaded === "number" ? uploaded : undefined
  let acceptedCount = 0
  let onTime = 0
  let late = 0
  let missing = 0
  let awaitingUpload = 0
  let notAccepted = 0
  let maxLatencyMs: number | undefined
  const rows = db
    .prepare("SELECT sent_at, status, received_at FROM push_probes")
    .all()
  for (const row of rows) {
    const status = typeof row["status"] === "number" ? row["status"] : null
    if (!accepted(status)) {
      notAccepted += 1
      continue
    }
    acceptedCount += 1
    const sentAt = Number(row["sent_at"])
    if (typeof row["received_at"] === "number") {
      const latency = Math.max(0, row["received_at"] - sentAt)
      maxLatencyMs = Math.max(maxLatencyMs ?? 0, latency)
      if (latency <= ON_TIME_MS) onTime += 1
      else late += 1
    } else if (
      lastUpload !== undefined &&
      lastUpload >= sentAt + MISSING_AFTER_MS
    )
      missing += 1
    else awaitingUpload += 1
  }
  const settled = onTime + late + missing
  // A send that never arrives fails the measurement at once; the on-time share counts only
  // from the decision's minimum number of sends.
  const failed =
    missing > 0 ||
    (acceptedCount >= MIN_SENDS && onTime / settled < ON_TIME_SHARE)
  const verdict = failed
    ? "fail"
    : acceptedCount < MIN_SENDS || awaitingUpload > 0
      ? "insufficient"
      : "pass"
  return {
    accepted: acceptedCount,
    onTime,
    late,
    missing,
    awaitingUpload,
    notAccepted,
    maxLatencyMs,
    verdict,
  }
}
