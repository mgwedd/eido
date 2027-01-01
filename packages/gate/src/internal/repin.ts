import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import {
  manifestFacts,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
} from "@eido/schemas"
import type { ConnectorManifest, GateRepinPrepare } from "@eido/schemas"
import { canonicalize } from "./canonical"
import {
  controlApprovalChallenge,
  ControlApprovalStale,
  type ControlAuthorization,
} from "./control-approvals"
import {
  getConnectorState,
  manifestHash,
  pinManifest,
  prepareManifestPin,
} from "./connectors"
import type { ConnectorState } from "./connectors"

// Re-pinning a drift-disabled connector (#97), or one that is on and whose reviewed manifest has a
// newer version: it keeps running on its pin until the owner signs. It is a signed `manifest.pin`
// control change, not an executor intent: the owner reviews the new manifest, and only a passkey
// assertion over its hash changes the pin. The reviewed manifest is a file the owner places on the Mac
// (`reviewed-manifests/<connector>.json` in the gate's data dir); the phone never supplies it.

export type RepinPrepared = {
  id: string
  purpose: "manifest.pin"
  target: string
  payload: string
  payloadHash: string
  nonce: string
  challenge: string
}

export type RepinRefusal =
  | "not_found"
  | "not_drifted"
  | "no_reviewed_manifest"
  | "invalid_manifest"
  | "mismatch"
  | "changed"

/** What a newer reviewed manifest would add to and take from what the pin allows, a line each. */
export type PinUpdate = {
  manifestHash: string
  added: string[]
  removed: string[]
}

type Checked =
  | { ok: true; manifest: ConnectorManifest; pinned: ConnectorManifest }
  | { ok: false; code: RepinRefusal }

/** The tools a server reported, or undefined when the gate's own newer copy turned it off. */
function reportedTools({
  manifest,
  drift,
}: ConnectorState): Set<string> | undefined {
  if (drift === null || drift.manifestHash !== undefined) return undefined
  const { added, removed } = drift
  // No server's report is empty: this row is from before the reviewed manifest's hash was kept.
  if (added.length === 0 && removed.length === 0) return undefined
  const kept = manifest.operations
    .map((op) => op.name)
    .filter((tool) => !removed.includes(tool))
  return new Set([...kept, ...added])
}

/**
 * The reviewed manifest, when it can replace the pin of this connector: one that is on, or that was
 * turned off for drift, and a reviewed manifest of the same name and a higher version. Where a
 * server reported other tools it must hold exactly those.
 */
function checkReviewed(
  db: DatabaseSync,
  name: string,
  reviewed: unknown
): Checked {
  const current = getConnectorState(db, name)
  if (current === undefined) return { ok: false, code: "not_found" }
  if (!current.enabled) {
    if (current.drift === null) return { ok: false, code: "not_drifted" }
    if (reviewed === undefined)
      return { ok: false, code: "no_reviewed_manifest" }
  }
  const checked = validateConnectorManifest(reviewed)
  if (
    !checked.ok ||
    checked.value.name !== name ||
    checked.value.version <= current.manifest.version
  )
    return {
      ok: false,
      code: current.enabled ? "not_drifted" : "invalid_manifest",
    }
  const manifest = checked.value
  const reported = current.enabled ? undefined : reportedTools(current)
  const proposed = new Set(manifest.operations.map((op) => op.name))
  if (
    reported !== undefined &&
    (proposed.size !== reported.size ||
      [...proposed].some((tool) => !reported.has(tool)))
  )
    return { ok: false, code: "mismatch" }
  return { ok: true, manifest, pinned: current.manifest }
}

/** The lines of a manifest as it is stored and signed, so that its keys' order makes no difference. */
function storedFacts(manifest: ConnectorManifest): string[] {
  const stored = validateConnectorManifest(JSON.parse(canonicalize(manifest)))
  if (!stored.ok) throw new Error("a valid manifest did not read back")
  return manifestFacts(stored.value)
}

/**
 * Everything the reviewed manifest would change on a connector, or undefined when it cannot replace
 * the pin. The owner reviews this list, whether the connector is on or was turned off, and nothing
 * changes until they sign the re-pin.
 */
export function pinUpdate(
  db: DatabaseSync,
  name: string,
  reviewed: unknown
): PinUpdate | undefined {
  const checked = checkReviewed(db, name, reviewed)
  if (!checked.ok) return undefined
  const pinned = storedFacts(checked.pinned)
  const proposed = storedFacts(checked.manifest)
  return {
    manifestHash: manifestHash(checked.manifest),
    added: proposed.filter((fact) => !pinned.includes(fact)),
    removed: pinned.filter((fact) => !proposed.includes(fact)),
  }
}

/**
 * Starts the ceremony. Changes no pin and no connector state; a new call supersedes an old card.
 * `shown` is the hash of the manifest whose changes the owner has on screen (`pinUpdate`): any other
 * one is not put before the passkey.
 */
export function prepareRepin(
  db: DatabaseSync,
  name: string,
  reviewed: unknown,
  { manifestHash: shown }: GateRepinPrepare
): { ok: true; prepared: RepinPrepared } | { ok: false; code: RepinRefusal } {
  const checked = checkReviewed(db, name, reviewed)
  if (!checked.ok) return checked
  if (manifestHash(checked.manifest) !== shown)
    return { ok: false, code: "changed" }
  return { ok: true, prepared: ceremony(db, checked.manifest) }
}

/** Prepares the signed `manifest.pin` ceremony over a checked manifest. */
function ceremony(
  db: DatabaseSync,
  manifest: ConnectorManifest
): RepinPrepared {
  const prepared = prepareManifestPin(db, manifest)
  return {
    id: prepared.id,
    purpose: "manifest.pin",
    target: prepared.target,
    payload: prepared.payload,
    payloadHash: prepared.payloadHash,
    nonce: prepared.nonce,
    challenge: controlApprovalChallenge(prepared),
  }
}

/**
 * Pins the reviewed manifest and re-enables the connector, only when the passkey assertion
 * verifies over the prepared hash. Any failure leaves the old pin and the connector disabled.
 */
export function applyRepin(
  db: DatabaseSync,
  name: string,
  reviewed: unknown,
  authorization: ControlAuthorization
):
  | { ok: true; manifestHash: string }
  | { ok: false; code: RepinRefusal | "refused" }
  | { ok: false; code: "stale"; message: string } {
  const checked = checkReviewed(db, name, reviewed)
  if (!checked.ok) return checked
  try {
    pinManifest(db, checked.manifest, "owner", authorization)
  } catch (error) {
    return error instanceof ControlApprovalStale
      ? { ok: false, code: "stale", message: error.reply }
      : { ok: false, code: "refused" }
  }
  return { ok: true, manifestHash: manifestHash(checked.manifest) }
}

export const REVIEWED_MANIFEST_DIR = "reviewed-manifests"

const CONNECTOR_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/**
 * The reviewed manifest for a connector: the owner's placed file first, else the committed one
 * in @eido/schemas; undefined when there is neither, `null` when the placed file is not JSON
 * (the manifest check then refuses it). Only names that cannot leave the directory are read.
 */
export function readReviewedManifest(
  dataDir: string,
  connector: string
): unknown {
  if (!CONNECTOR_NAME.test(connector)) return undefined
  let text: string
  try {
    text = readFileSync(
      join(dataDir, REVIEWED_MANIFEST_DIR, `${connector}.json`),
      "utf8"
    )
  } catch {
    return Object.hasOwn(REVIEWED_MANIFESTS, connector)
      ? REVIEWED_MANIFESTS[connector]
      : undefined
  }
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
