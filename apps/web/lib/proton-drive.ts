import {
  validateGateProtonDriveListing,
  validateGateProtonDrivePrepared,
  validateGateProtonDriveView,
  type GateProtonDriveListing,
  type GateProtonDriveSettings,
  type GateProtonDriveView,
  type ProtonDriveFile,
  type ProtonDriveFolder,
  type ProtonDriveLinkSecret,
} from "@eido/schemas"
import type { ToolLimitOutcome } from "@/lib/ask-settings"
import {
  callElevated,
  loadView,
  signSettings,
  type ElevatedResult,
  type ViewLoad,
} from "@/lib/owner-settings"

// Settings, Proton Drive (ADR 0022): the folders eido may read, each through a view-only share
// link the owner made. What is signed is the public half of the link. The secret half is read
// from its field at send time, goes to the gate's vault and is never shown again.

const DRIVE_PATH = "/proton-drive"
/** The most folders the gate takes. */
export const MAX_FOLDERS = 16

export const loadDrive = (
  signal?: AbortSignal
): Promise<ViewLoad<GateProtonDriveView>> =>
  loadView(DRIVE_PATH, validateGateProtonDriveView, signal)

export const lookInFolder = (
  folder: string
): Promise<ElevatedResult<GateProtonDriveListing>> =>
  callElevated(`${DRIVE_PATH}/look`, validateGateProtonDriveListing, { folder })

export const signDrive = (
  settings: GateProtonDriveSettings,
  replaces: string,
  readSecrets: () => ProtonDriveLinkSecret[]
): Promise<ToolLimitOutcome> =>
  signSettings({
    path: DRIVE_PATH,
    target: "proton-drive",
    settings,
    replaces,
    validatePrepared: validateGateProtonDrivePrepared,
    secrets: () => ({ secrets: readSecrets() }),
  })

/** The two halves of a share link, or undefined for text that is not one. */
export function parseLink(
  text: string
): { token: string; key: string } | undefined {
  const match =
    /^https:\/\/drive\.proton\.me\/urls\/([A-Za-z0-9]{4,64})#([A-Za-z0-9_-]{4,128})$/.exec(
      text.trim()
    )
  const [, token, key] = match ?? []
  return token === undefined || key === undefined ? undefined : { token, key }
}

/** An id for a new folder, from its name, that no signed folder has. */
export function folderId(
  name: string,
  folders: readonly ProtonDriveFolder[]
): string {
  const base =
    name
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28) || "folder"
  const taken = new Set(folders.map(({ id }) => id))
  let id = base
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${String(n)}`
  return id
}

export type DriveTree = {
  folders: { name: string; tree: DriveTree }[]
  files: ProtonDriveFile[]
}

const byName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name)

/** The listed files as folders in folders, each level by name. */
export function treeOf(files: readonly ProtonDriveFile[]): DriveTree {
  type Building = { folders: Map<string, Building>; files: ProtonDriveFile[] }
  const root: Building = { folders: new Map(), files: [] }
  for (const file of files) {
    let level = root
    for (const name of file.path) {
      let next = level.folders.get(name)
      if (next === undefined) {
        next = { folders: new Map(), files: [] }
        level.folders.set(name, next)
      }
      level = next
    }
    level.files.push(file)
  }
  const finish = (level: Building): DriveTree => ({
    folders: [...level.folders]
      .map(([name, inner]) => ({ name, tree: finish(inner) }))
      .sort(byName),
    files: [...level.files].sort(byName),
  })
  return finish(root)
}

/** The line above the tree: how much there is, and what could not be shown. */
export function listingLine(listing: GateProtonDriveListing): string {
  const { files, unreadable, truncated } = listing
  const count = `${String(files.length)} ${files.length === 1 ? "file" : "files"}`
  if (truncated)
    return `Only the first ${count}. The folder holds more than eido reads.`
  if (unreadable > 0)
    return `${count}. ${String(unreadable)} more could not be read.`
  return `${count}.`
}
