import type { DatabaseSync } from "node:sqlite"
import type { GateConnectorHealth } from "@eido/schemas"
import { append } from "./audit"
import { BridgeError } from "./bridge/errors"
import type { ProtonBridge } from "./bridge/bridge"
import { payloadHash } from "./canonical"
import {
  beginConnectorRead,
  disableConnectorAfterAuthFailure,
  getConnectorHealth,
  markConnectorSessionUnavailable,
  recordConnectorReadFailure,
  recordConnectorReadSuccess,
  releaseConnectorProbe,
} from "./connector-health"
import type { ReadAttempt } from "./connector-health"
import { withoutStoppedAlert } from "./connector-stopped"
import { autoPinManifest, disableOutdatedPin } from "./connectors"
import { apiError } from "./http"
import type { GateRequest, Reply } from "./http"

// After the Mac-side `connect` command (#98) stores a credential in the vault, it asks the gate,
// over the control socket only, to check the connector: POST /connectors/{name}/connected. The
// gate runs the connector's health probe (a real read with the new credential) and records the
// result through the same health transitions a read makes (#24). A connector disabled because
// its credential was refused is enabled again here; one disabled for manifest drift or a missing
// signed pin is not, since only a re-reviewed pin clears that. A connector that was never pinned
// is pinned here first from its reviewed manifest, by the gate itself with no signature (#1218).
// The audit row holds a hash of the outcome only, never the credential or its hash.

/**
 * What a connector's health probe saw; it never throws. `session_unavailable`: the probe could
 * not reach the process that serves the connector on the Mac (the session bridge, or the Eido
 * Helper's own LaunchAgent, #1263), so nothing was read and the breaker is left as it was.
 */
export type ProbeOutcome =
  | "ok"
  | "auth_failed"
  | "handshake_failed"
  | "unreachable"
  | "timeout"
  | "unavailable"
  | "not_open"
  | "payment_required"
  | "session_unavailable"
export type ConnectorProbe = () => Promise<ProbeOutcome>
export type ConnectorProbes = Readonly<Record<string, ConnectorProbe>>
/** The reviewed manifest for a connector: the owner's placed file, else the repo's (repin.ts). */
export type ReviewedManifestReader = (connector: string) => unknown

const CONNECTED_PATH = /^\/connectors\/([a-z0-9][a-z0-9-]{0,63})\/connected$/

/** A Bridge probe: one folder list, which needs an IMAP login with the stored password. */
export function bridgeProbe(
  mail: Pick<ProtonBridge, "listFolders">
): ConnectorProbe {
  return async () => {
    try {
      await mail.listFolders()
      return "ok"
    } catch (error) {
      if (error instanceof BridgeError) {
        if (error.code === "auth_failed") return "auth_failed"
        if (error.code === "handshake_failed") return "handshake_failed"
      }
      return "unavailable"
    }
  }
}

/** Runs a probe; one that throws counts as unavailable. */
export async function runProbe(probe: ConnectorProbe): Promise<ProbeOutcome> {
  try {
    return await probe()
  } catch {
    return "unavailable"
  }
}

/** Whether the connector's health was written since this attempt began, a new credential included. */
function isStale(
  db: DatabaseSync,
  name: string,
  attempt: ReadAttempt
): boolean {
  const row = db
    .prepare("SELECT health_generation FROM connectors WHERE name = ?")
    .get(name)
  return row?.["health_generation"] !== attempt.generation
}

/**
 * Records what a probe saw through the health transitions a read makes (#24). A probe that health
 * moved on from while it ran records nothing: it may have used the credential the owner has just
 * replaced, and its refusal must not turn the repaired connector off.
 */
export function recordProbeOutcome(
  db: DatabaseSync,
  name: string,
  attempt: ReadAttempt,
  outcome: ProbeOutcome,
  at: number
): void {
  if (isStale(db, name, attempt)) return
  if (outcome === "ok") recordConnectorReadSuccess(db, name, attempt, at)
  else if (outcome === "auth_failed") disableConnectorAfterAuthFailure(db, name)
  else if (outcome === "session_unavailable") {
    markConnectorSessionUnavailable(db, name)
    releaseConnectorProbe(db, name, attempt)
  } else recordConnectorReadFailure(db, name, outcome, attempt, at)
}

/** POST /connectors/{name}/connected, or undefined when the request is another route. */
export async function connectedRoute(
  request: GateRequest,
  db: DatabaseSync,
  probes: ConnectorProbes | undefined,
  now: () => number,
  reviewed: ReviewedManifestReader | undefined
): Promise<Reply | undefined> {
  if (request.method !== "POST") return undefined
  const match = CONNECTED_PATH.exec(request.path)
  if (match === null) return undefined
  return checkConnector(db, match[1] ?? "", probes, now, reviewed)
}

/** What the signed Connect of a connector that takes no credential is a change to. */
export const enableTarget = (connector: string): string =>
  `connector_enable:${connector}`

const REVIEW_NEEDED = () =>
  apiError(
    403,
    "forbidden",
    "the connector stays disabled until its reviewed manifest is pinned again; open Connectors in Eido and choose Review and re-pin"
  )

const SELECT_ROW =
  "SELECT enabled, last_error, drift_json FROM connectors WHERE name = ?"

/**
 * Runs a connector's health probe after it gets a new credential, re-enabling it when its old
 * credential was refused, and pinning it first from its reviewed manifest when it was never
 * pinned. The control socket's connected route, the web app's signed secret routes (#661) and
 * Google connect all use it.
 */
export async function checkConnector(
  db: DatabaseSync,
  name: string,
  probes: ConnectorProbes | undefined,
  now: () => number,
  reviewed: ReviewedManifestReader | undefined
): Promise<Reply> {
  const probe = probes?.[name]
  if (probe === undefined)
    return apiError(
      503,
      "unavailable",
      "the gate has no health probe for this connector; check its configuration"
    )
  const row = db.prepare(SELECT_ROW).get(name)
  // A fresh auto-pin is enabled with no error and no drift, so it is not a re-enable.
  const disabled = row !== undefined && row["enabled"] !== 1
  if (row === undefined) {
    const pinned = autoPinManifest(db, name, reviewed?.(name))
    if (!pinned.ok) {
      if (pinned.code === "invalid_manifest")
        return apiError(
          422,
          "invalid_request",
          "the reviewed manifest for this connector is invalid or names another connector; it stays off"
        )
      return apiError(
        404,
        "not_found",
        "no connector with that name is pinned and it has no reviewed manifest"
      )
    }
  } else if (
    disabled &&
    (row["last_error"] !== "auth_failed" || row["drift_json"] !== null)
  )
    return REVIEW_NEEDED()
  const started = now()
  // A new credential deserves an immediate check: lift any backoff, drop a stale probe lease,
  // and re-enable a connector whose old credential was refused. The generation bump makes any
  // read still in flight with the old credential record nothing.
  db.prepare(
    `UPDATE connectors SET
       enabled = 1,
       health = CASE WHEN enabled = 0 THEN 'open' ELSE health END,
       next_attempt_at = CASE WHEN enabled = 1 AND health = 'healthy' THEN NULL ELSE ? END,
       probe_started_at = NULL, probe_lease_id = NULL,
       health_generation = health_generation + 1
     WHERE name = ?`
  ).run(new Date(started).toISOString(), name)
  // The row is now enabled with no backoff and no lease, and nothing ran in between (these
  // statements are synchronous), so the read is admitted as a probe or a plain read.
  const attempt = beginConnectorRead(db, name, started)
  const outcome = await withoutStoppedAlert(db, name, async () => {
    const probed = await runProbe(probe)
    recordProbeOutcome(db, name, attempt, probed, now())
    return probed
  })
  append(db, {
    actor: "owner",
    action: "connector.connected",
    target: name,
    detailHash: payloadHash({ outcome, reenabled: disabled }),
  })
  // A failure on an old pin may be the pin's own doing, for example a host the service has left:
  // send the owner to the signed re-pin. A connector that still works keeps its pin.
  if (
    (outcome === "unavailable" ||
      outcome === "not_open" ||
      outcome === "payment_required" ||
      outcome === "handshake_failed" ||
      outcome === "unreachable" ||
      outcome === "timeout") &&
    disableOutdatedPin(db, name, reviewed?.(name))
  )
    return REVIEW_NEEDED()
  const body: GateConnectorHealth = {
    connectors: getConnectorHealth(db).filter(
      (connector) => connector.name === name
    ),
  }
  return { status: 200, body }
}
