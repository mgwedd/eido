import { validateGateProtonDriveSettings } from "@eido/schemas"
import type { GateProtonDriveSettings } from "@eido/schemas"
import { canonicalize } from "../canonical"
import { ownerTable } from "../owner-table"

/** The folders the owner signed (ADR 0022). Off until they sign one. */
export const DRIVE_TARGET = "proton-drive"

function problem({ folders }: GateProtonDriveSettings): string | undefined {
  if (new Set(folders.map(({ id }) => id)).size !== folders.length)
    return "two folders have one id"
  if (new Set(folders.map(({ token }) => token)).size !== folders.length)
    return "a link is listed twice"
  return undefined
}

export const driveSettings = ownerTable<GateProtonDriveSettings>({
  target: DRIVE_TARGET,
  table: "approved_proton_drive",
  action: "drive.folders.changed",
  validate: validateGateProtonDriveSettings,
  problem,
  // Fewer of the same folders, each exactly as signed.
  narrower: (before, after) => {
    const kept = new Set(before.folders.map((folder) => canonicalize(folder)))
    return after.folders.every((folder) => kept.has(canonicalize(folder)))
  },
  empty: { folders: [] },
})
