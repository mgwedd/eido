import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { ConnectorManifest, GateConnectorHealth } from "@eido/schemas"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import { reportConnectorStopped } from "./connector-stopped"
import { getPinnedManifest } from "./connectors"
import {
  dailyRequestLimit,
  nextLocalMidnight,
  requestsToday,
} from "./connector-quota"

/** A probe reservation expires if the gate process stops mid-request. */
const PROBE_LEASE_MS = 60_000
const BACKOFF_FACTOR = 2

type ConnectorHealth = GateConnectorHealth["connectors"][number]
export type ReadAttempt = {
  allowed: boolean
  probe: boolean
  generation: number
  probeLeaseId?: string
  reason?: "connector_open" | "connector_backoff" | "connector_disabled"
}

/**
 * The read-only projection served to the data plane and Today API. A connector with a daily
 * request limit (its manifest's, or the Google default for Gmail and Drive) also reports today's
 * request count and limit; once the budget is spent it shows as degraded with "Daily limit" until
 * the next local midnight (`nextSyncAt`).
 */
export function getConnectorHealth(
  db: DatabaseSync,
  now = Date.now()
): ConnectorHealth[] {
  return db
    .prepare(
      `SELECT name, health, consecutive_failures, next_attempt_at, last_error,
              quota_day, quota_requests
       FROM connectors ORDER BY name`
    )
    .all()
    .map((row) => {
      const name = String(row["name"])
      const health = row["health"] as ConnectorHealth["health"]
      const limit = dailyRequestLimit(db, name)
      const used =
        limit === undefined
          ? 0
          : requestsToday(
              {
                quota_day: row["quota_day"],
                quota_requests: row["quota_requests"],
              },
              now
            )
      const spent = limit !== undefined && used >= limit && health !== "open"
      return {
        name,
        health: spent ? "degraded" : health,
        consecutiveFailures: Number(row["consecutive_failures"]),
        ...(spent
          ? { lastError: "Daily limit" }
          : row["last_error"] === SESSION_UNAVAILABLE
            ? { unavailable: SESSION_UNAVAILABLE }
            : typeof row["last_error"] === "string"
              ? { lastError: row["last_error"] }
              : {}),
        ...(typeof row["next_attempt_at"] === "string"
          ? { nextAttemptAt: row["next_attempt_at"] }
          : {}),
        ...(limit === undefined
          ? {}
          : { requestsToday: used, requestLimit: limit }),
        ...(spent
          ? { nextSyncAt: new Date(nextLocalMidnight(now)).toISOString() }
          : {}),
      }
    })
}

/**
 * Admit a read for an enabled connector. An open connector gets one atomic probe reservation only
 * after its backoff elapsed; concurrent reads see the reservation and are refused.
 */
export function beginConnectorRead(
  db: DatabaseSync,
  name: string,
  now = Date.now(),
  method = "GET"
): ReadAttempt {
  db.exec("BEGIN IMMEDIATE")
  try {
    const row = db
      .prepare(
        `SELECT enabled, health, next_attempt_at, probe_started_at,
                health_generation
         FROM connectors WHERE name = ?`
      )
      .get(name)
    if (row?.["enabled"] !== 1) {
      db.exec("ROLLBACK")
      return {
        allowed: false,
        probe: false,
        generation: -1,
        reason: "connector_disabled",
      }
    }
    const generation = Number(row["health_generation"])
    if (row["health"] !== "open") {
      if (
        row["health"] === "degraded" &&
        typeof row["next_attempt_at"] === "string" &&
        Date.parse(row["next_attempt_at"]) > now
      ) {
        db.exec("ROLLBACK")
        return {
          allowed: false,
          probe: false,
          generation,
          reason: "connector_backoff",
        }
      }
      db.exec("COMMIT")
      return { allowed: true, probe: false, generation }
    }
    const nextAttemptAt = row["next_attempt_at"]
    if (
      typeof nextAttemptAt !== "string" ||
      Date.parse(nextAttemptAt) > now ||
      method !== "GET" ||
      (typeof row["probe_started_at"] === "string" &&
        now - Date.parse(row["probe_started_at"]) < PROBE_LEASE_MS)
    ) {
      db.exec("ROLLBACK")
      return {
        allowed: false,
        probe: false,
        generation,
        reason: "connector_open",
      }
    }
    const probeLeaseId = randomUUID()
    db.prepare(
      `UPDATE connectors SET probe_started_at = ?, probe_lease_id = ?
       WHERE name = ? AND health = 'open'`
    ).run(new Date(now).toISOString(), probeLeaseId, name)
    db.exec("COMMIT")
    return { allowed: true, probe: true, generation, probeLeaseId }
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

/** Clear a probe reservation when no upstream read was made (for example, no vault credential). */
export function releaseConnectorProbe(
  db: DatabaseSync,
  name: string,
  attempt: ReadAttempt
): void {
  db.prepare(
    `UPDATE connectors SET probe_started_at = NULL, probe_lease_id = NULL
     WHERE name = ? AND health = 'open' AND probe_lease_id = ? AND health_generation = ?`
  ).run(name, attempt.probeLeaseId ?? "", attempt.generation)
}

/** Record an actual successful read; it is the only transition that closes an open breaker. */
export function recordConnectorReadSuccess(
  db: DatabaseSync,
  name: string,
  attempt: ReadAttempt,
  now = Date.now()
): void {
  const row = db
    .prepare(
      "SELECT health, probe_started_at, probe_lease_id, health_generation FROM connectors WHERE name = ?"
    )
    .get(name)
  if (row === undefined) return
  if (Number(row["health_generation"]) !== attempt.generation) return
  if (
    row["health"] === "open" &&
    (!attempt.probe ||
      row["probe_started_at"] === null ||
      row["probe_lease_id"] !== attempt.probeLeaseId)
  )
    return
  if (attempt.probe) {
    db.prepare(
      `UPDATE connectors SET health = 'healthy', consecutive_failures = 0,
         next_attempt_at = NULL, last_error = NULL, probe_started_at = NULL,
         probe_lease_id = NULL, health_generation = health_generation + 1,
         last_success_at = ?
       WHERE name = ? AND health = 'open' AND health_generation = ?
         AND probe_lease_id = ?`
    ).run(
      new Date(now).toISOString(),
      name,
      attempt.generation,
      attempt.probeLeaseId ?? ""
    )
  } else {
    db.prepare(
      `UPDATE connectors SET health = 'healthy', consecutive_failures = 0,
         next_attempt_at = NULL, last_error = NULL, probe_started_at = NULL,
         probe_lease_id = NULL, health_generation = health_generation + 1,
         last_success_at = ?
       WHERE name = ? AND health_generation = ? AND health != 'open'
         AND probe_started_at IS NULL`
    ).run(new Date(now).toISOString(), name, attempt.generation)
  }
}

/** Why a read failed; the connector's `lastError` while it backs off. */
export type ReadFailureCode =
  | "handshake_failed"
  /** No connection was opened, so nothing left this Mac: usually it has no internet. */
  | "unreachable"
  | "timeout"
  | "unavailable"
  /** The app on this Mac that answers for the connector is not running. */
  | "not_open"
  | "rate_limited"
  /** The upstream answered 402: SimpleFIN Bridge reads nothing until it is paid. */
  | "payment_required"

/**
 * Whether a failure stayed on this Mac: nothing reached a service that would need fewer requests.
 * It is an internet read that never connected, or an app here that is not open (Things) or not
 * answering (Proton Bridge).
 */
function failedOnThisMac(
  errorCode: ReadFailureCode,
  manifest: ConnectorManifest
): boolean {
  return (
    errorCode === "unreachable" ||
    errorCode === "not_open" ||
    (errorCode === "handshake_failed" && manifest.egress.hosts.length === 0)
  )
}

/**
 * Record a network/handshake failure, a rate limit or a payment due, using the manifest's breaker
 * and backoff policy. An upstream `Retry-After` (already capped by the caller) sets the floor of the wait.
 * A failure that stayed on this Mac waits no longer than the first half-open probe does, however
 * many came before it: the longer wait spares a service, and none was asked (ADR 0003).
 */
export function recordConnectorReadFailure(
  db: DatabaseSync,
  name: string,
  errorCode: ReadFailureCode,
  attempt: ReadAttempt,
  now = Date.now(),
  random = Math.random,
  retryAfterMs = 0
): void {
  const row = db
    .prepare(
      "SELECT health, consecutive_failures, probe_lease_id, health_generation FROM connectors WHERE name = ?"
    )
    .get(name)
  const manifest = getPinnedManifest(db, name)
  if (row === undefined || manifest === undefined) return
  if (Number(row["health_generation"]) !== attempt.generation) return
  if (
    row["health"] === "open" &&
    (!attempt.probe || row["probe_lease_id"] !== attempt.probeLeaseId)
  )
    return
  if (row["health"] !== "open" && attempt.probe) return
  const failures = Number(row["consecutive_failures"]) + 1
  const { failureThreshold } = manifest.health.breaker
  const { baseMs, maxMs, jitter } = manifest.health.backoff
  const ceiling = Math.min(maxMs, baseMs * BACKOFF_FACTOR ** (failures - 1))
  const state = failures >= failureThreshold ? "open" : "degraded"
  const jittered = jitter ? Math.floor(random() * ceiling) : ceiling
  const { halfOpenProbeAfterMs } = manifest.health.breaker
  const backoff =
    state === "open" ? Math.max(jittered, halfOpenProbeAfterMs) : jittered
  const delay = Math.max(
    retryAfterMs,
    failedOnThisMac(errorCode, manifest)
      ? Math.min(backoff, halfOpenProbeAfterMs)
      : backoff
  )
  db.prepare(
    `UPDATE connectors SET health = ?, consecutive_failures = ?,
       next_attempt_at = ?, last_error = ?, probe_started_at = NULL,
       probe_lease_id = NULL, health_generation = health_generation + 1
     WHERE name = ? AND health_generation = ?
       AND ((? = 1 AND health = 'open' AND probe_lease_id = ?)
         OR (? = 0 AND health != 'open' AND probe_started_at IS NULL))`
  ).run(
    state,
    failures,
    new Date(now + delay).toISOString(),
    errorCode,
    name,
    attempt.generation,
    Number(attempt.probe),
    attempt.probeLeaseId ?? "",
    Number(attempt.probe)
  )
}

const SESSION_UNAVAILABLE = "session_unavailable"

/**
 * Marks a session-bound connector (Things, Apple, local files) as unavailable because the owner's
 * Mac login session is signed out (#828). It is not a breaker failure: health, the failure count
 * and the backoff stay as they were, and the generation is not bumped, so the caller's probe
 * release still applies. The next successful read clears it. An approved write or Undo that finds the
 * bridge down marks it too, and the next one that executes clears it (#996).
 */
export function markConnectorSessionUnavailable(
  db: DatabaseSync,
  name: string
): void {
  db.prepare("UPDATE connectors SET last_error = ? WHERE name = ?").run(
    SESSION_UNAVAILABLE,
    name
  )
}

/**
 * Clears the session mark, and only that mark: a breaker error in `last_error` stays. Used by the
 * routes of connectors that do not track reads through the breaker and by the executor after a
 * write succeeds.
 */
export function clearConnectorSessionUnavailable(
  db: DatabaseSync,
  name: string
): void {
  db.prepare(
    "UPDATE connectors SET last_error = NULL WHERE name = ? AND last_error = ?"
  ).run(name, SESSION_UNAVAILABLE)
}

/** Disable an enabled connector after auth is rejected; this is not a retryable health failure. */
export function disableConnectorAfterAuthFailure(
  db: DatabaseSync,
  name: string
): void {
  const result = db
    .prepare(
      `UPDATE connectors SET enabled = 0, health = 'open', last_error = 'auth_failed',
         next_attempt_at = NULL, probe_started_at = NULL, probe_lease_id = NULL,
         health_generation = health_generation + 1 WHERE name = ? AND enabled = 1`
    )
    .run(name)
  if (Number(result.changes) === 1) {
    append(db, {
      actor: "system",
      action: "connector.disabled_auth_failed",
      target: name,
      detailHash: payloadHash({ errorClass: "auth_failed" }),
    })
    reportConnectorStopped(db, name)
  }
}

const ACCOUNT_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Records or clears a Google connector's connected account email (#672). Only a well-formed email
 * address is stored; anything else is ignored so a malformed upstream answer or secret can never
 * land in the column.
 */
export function recordConnectorAccountEmail(
  db: DatabaseSync,
  name: string,
  email: string | null
): void {
  if (
    email !== null &&
    (email.length < 3 || email.length > 254 || !ACCOUNT_EMAIL.test(email))
  )
    return
  db.prepare("UPDATE connectors SET account_email = ? WHERE name = ?").run(
    email,
    name
  )
}
