import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import {
  manifestFacts,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
} from "@eido/schemas"
import type { ConnectorManifest } from "@eido/schemas"
import {
  controlApprovalChallenge,
  type ControlAuthorization,
} from "./control-approvals"
import {
  getConnectorState,
  manifestHash,
  pinManifest,
  prepareManifestPin,
} from "./connectors"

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

/** What a newer reviewed manifest would add to and take from what the pin allows, a line each. */
export type PinUpdate = {
  manifestHash: string
  added: string[]
  removed: string[]
}

/**
 * What the reviewed manifest would change on a connector that is on, or undefined when it has none
 * with a higher version. Nothing changes until the owner signs the re-pin.
 */
export function pinUpdate(
  db: DatabaseSync,
  name: string,
  reviewed: unknown
): PinUpdate | undefined {
  const current = getConnectorState(db, name)
  if (current?.enabled !== true) return undefined
  const checked = validateConnectorManifest(reviewed)
  if (
    !checked.ok ||
    checked.value.name !== name ||
    checked.value.version <= current.manifest.version
  )
    return undefined
  const pinned = manifestFacts(current.manifest)
  const proposed = manifestFacts(checked.value)
  return {
    manifestHash: manifestHash(checked.value),
    added: proposed.filter((fact) => !pinned.includes(fact)),
    removed: pinned.filter((fact) => !proposed.includes(fact)),
  }
}

type Checked =
  { ok: true; manifest: ConnectorManifest } | { ok: false; code: RepinRefusal }

/**
 * The reviewed manifest, when it can replace the pin of this connector. For one that is on, a newer
 * version is enough (`pinUpdate` shows the owner what differs). For a drifted one: same name, a
 * higher version, and exactly the tool names the server reported (the pinned names, less the
 * removed, plus the added). The names tie what is signed to the drift the owner was shown.
 */
function checkReviewed(
  db: DatabaseSync,
  name: string,
  reviewed: unknown
): Checked {
  const current = getConnectorState(db, name)
  if (current === undefined) return { ok: false, code: "not_found" }
  if (current.enabled) {
    const newer = validateConnectorManifest(reviewed)
    return newer.ok && pinUpdate(db, name, reviewed) !== undefined
      ? { ok: true, manifest: newer.value }
      : { ok: false, code: "not_drifted" }
  }
  if (current.drift === null) return { ok: false, code: "not_drifted" }
  if (reviewed === undefined) return { ok: false, code: "no_reviewed_manifest" }
  const checked = validateConnectorManifest(reviewed)
  if (!checked.ok) return { ok: false, code: "invalid_manifest" }
  const manifest = checked.value
  if (manifest.name !== name || manifest.version <= current.manifest.version)
    return { ok: false, code: "invalid_manifest" }
  const observed = new Set(
    current.manifest.operations
      .map((op) => op.name)
      .filter((tool) => !current.drift?.removed.includes(tool))
  )
  for (const tool of current.drift.added) observed.add(tool)
  const proposed = new Set(manifest.operations.map((op) => op.name))
  if (
    proposed.size !== observed.size ||
    [...proposed].some((tool) => !observed.has(tool))
  )
    return { ok: false, code: "mismatch" }
  return { ok: true, manifest }
}

/** Starts the ceremony. Changes no pin and no connector state; a new call supersedes an old card. */
export function prepareRepin(
  db: DatabaseSync,
  name: string,
  reviewed: unknown
): { ok: true; prepared: RepinPrepared } | { ok: false; code: RepinRefusal } {
  const checked = checkReviewed(db, name, reviewed)
  if (!checked.ok) return checked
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
  | { ok: false; code: RepinRefusal | "refused" } {
  const checked = checkReviewed(db, name, reviewed)
  if (!checked.ok) return checked
  try {
    pinManifest(db, checked.manifest, "owner", authorization)
  } catch {
    return { ok: false, code: "refused" }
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
