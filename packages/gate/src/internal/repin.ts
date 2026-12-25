import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import {
  manifestFacts,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
} from "@eido/schemas"
import type { ConnectorManifest } from "@eido/schemas"
import { canonicalize } from "./canonical"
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
 * What the reviewed manifest would change on a connector that is on, or that drift turned off, in
 * full: what each tool may do and when eido asks, not only which tools there are. Undefined when
 * there is none the owner could sign now. Nothing changes until they sign the re-pin.
 */
export function pinUpdate(
  db: DatabaseSync,
  name: string,
  reviewed: unknown
): PinUpdate | undefined {
  const checked = checkReviewed(db, name, reviewed)
  return checked.ok ? changeOf(checked.pinned, checked.manifest) : undefined
}

/** The lines of a manifest as it is stored and signed, so its keys' order makes no difference. */
function storedFacts(manifest: ConnectorManifest): string[] {
  const stored = validateConnectorManifest(JSON.parse(canonicalize(manifest)))
  if (!stored.ok) throw new Error("a valid manifest did not read back")
  return manifestFacts(stored.value)
}

function changeOf(
  current: ConnectorManifest,
  manifest: ConnectorManifest
): PinUpdate {
  const pinned = storedFacts(current)
  const proposed = storedFacts(manifest)
  return {
    manifestHash: manifestHash(manifest),
    added: proposed.filter((fact) => !pinned.includes(fact)),
    removed: pinned.filter((fact) => !proposed.includes(fact)),
  }
}

type Checked =
  | { ok: true; pinned: ConnectorManifest; manifest: ConnectorManifest }
  | { ok: false; code: RepinRefusal }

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
  const pinned = current.manifest
  if (current.enabled) {
    const newer = validateConnectorManifest(reviewed)
    return newer.ok &&
      newer.value.name === name &&
      newer.value.version > pinned.version
      ? { ok: true, pinned, manifest: newer.value }
      : { ok: false, code: "not_drifted" }
  }
  if (current.drift === null) return { ok: false, code: "not_drifted" }
  if (reviewed === undefined) return { ok: false, code: "no_reviewed_manifest" }
  const checked = validateConnectorManifest(reviewed)
  if (!checked.ok) return { ok: false, code: "invalid_manifest" }
  const manifest = checked.value
  if (manifest.name !== name || manifest.version <= pinned.version)
    return { ok: false, code: "invalid_manifest" }
  const observed = new Set(
    pinned.operations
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
  return { ok: true, pinned, manifest }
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
