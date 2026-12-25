import type { DatabaseSync } from "node:sqlite"
import {
  validateGateFileRoots,
  validateGateFileRootsRequest,
} from "@eido/schemas"
import type { GateFileRoot, GateFileRoots } from "@eido/schemas"
import { canonicalize } from "../canonical"
import { ControlStateError } from "../control-checkpoint"
import type { ControlAuthorization } from "../control-approvals"
import { ownerTable } from "../owner-table"
import { HostRootNotApproved } from "./file-helper"
import type { FileHelper } from "./file-helper"

/** Every file-roots change is one signed policy.set ceremony on this target. */
export const FILE_ROOTS_TARGET = "file-roots"

const ABSOLUTE = /^(?:\/|[A-Za-z]:\\)/

/** The helper answered that it cannot identify this requested root. Carries the id only. */
export class FileRootUnidentified extends Error {
  readonly rootId: string
  constructor(rootId: string) {
    super("file root cannot be identified")
    this.rootId = rootId
  }
}

/** The host refused to identify this requested root: it is not on its approved list. Carries the id only. */
export class FileRootNotApproved extends Error {
  readonly rootId: string
  constructor(rootId: string) {
    super("file root is not approved on the host")
    this.rootId = rootId
  }
}

/** Identifies one root, naming it by id when the host has not approved it. */
async function identify(helper: FileHelper, id: string, path: string) {
  try {
    return await helper({ op: "identify", path })
  } catch (error) {
    if (error instanceof HostRootNotApproved) throw new FileRootNotApproved(id)
    throw error
  }
}

/** Unique ids, unique directories and absolute canonical paths. */
function problem({ roots }: GateFileRoots): string | undefined {
  const ids = new Set(roots.map((r) => r.id))
  const dirs = new Set(roots.map((r) => `${r.root.dev}:${r.root.ino}`))
  if (ids.size !== roots.length) return "two folders have one id"
  if (dirs.size !== roots.length) return "a folder is listed twice"
  return roots.every((r) => ABSOLUTE.test(r.root.path))
    ? undefined
    : "a path is not absolute"
}

export const fileRoots = ownerTable<GateFileRoots | undefined>({
  target: FILE_ROOTS_TARGET,
  table: "approved_file_roots",
  action: "files.roots.changed",
  name: "file roots",
  hashName: "rootsHash",
  validate: validateGateFileRoots,
  problem: (value) => (value === undefined ? undefined : problem(value)),
  // Fewer of the same folders, each exactly as signed.
  narrower: (before, after) => {
    const kept = new Set(before?.roots.map((root) => canonicalize(root)))
    return after?.roots.every((root) => kept.has(canonicalize(root))) === true
  },
  empty: undefined,
})

/**
 * Captures each requested root's canonical path and identity with the helper, then prepares
 * the signed ceremony over exactly those values. A root replaced later no longer matches.
 */
export async function prepareFileRoots(
  db: DatabaseSync,
  helper: FileHelper,
  value: unknown
) {
  const request = validateGateFileRootsRequest(value)
  if (!request.ok) throw new Error("invalid file roots")
  const roots: GateFileRoots["roots"] = []
  for (const requested of request.value.roots) {
    const identified = await identify(helper, requested.id, requested.path)
    if (!identified.ok) throw new FileRootUnidentified(requested.id)
    if (identified.op !== "identify")
      throw new Error("file helper answered another operation")
    roots.push({
      id: requested.id,
      root: {
        path: identified.canonicalPath,
        dev: identified.dev,
        ino: identified.ino,
        trashDir: requested.trashDir,
      },
    })
  }
  return fileRoots.prepare(db, { roots })
}

/**
 * Asks the helper to identify each root again and returns the id of the first one whose
 * canonical path, dev or ino differs from the captured values, or that it can no longer
 * identify. Undefined when every root is unchanged. A helper fault throws.
 */
export async function changedFileRoot(
  helper: FileHelper,
  roots: GateFileRoots
): Promise<string | undefined> {
  for (const { id, root } of roots.roots) {
    const identified = await identify(helper, id, root.path)
    if (!identified.ok) return id
    if (identified.op !== "identify")
      throw new Error("file helper answered another operation")
    if (
      identified.canonicalPath !== root.path ||
      identified.dev !== root.dev ||
      identified.ino !== root.ino
    )
      return id
  }
  return undefined
}

/** Stores the roots only inside a verified, single-use owner approval of this exact payload. */
export function setFileRoots(
  db: DatabaseSync,
  value: unknown,
  authorization?: ControlAuthorization
): void {
  fileRoots.set(db, value, authorization)
}

/**
 * The approved root with this id, re-verified against its signed approval, its audit row and
 * the chain on every call. Anything missing, tampered, stale or unknown returns undefined.
 */
export function approvedFileRoot(
  db: DatabaseSync,
  id: string
): GateFileRoot | undefined {
  return approvedFileRoots(db)?.roots.find((r) => r.id === id)?.root
}

/** The complete root set only when its owner approval and audit binding still verify. */
export function approvedFileRoots(db: DatabaseSync): GateFileRoots | undefined {
  try {
    return fileRoots.approved(db)
  } catch (error) {
    if (error instanceof ControlStateError) throw error
    return undefined
  }
}
