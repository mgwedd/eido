import { checkRelativeFilePath } from "./path"

/** At most this many folders are listed from a root. */
export const MAX_FOLDERS = 1000
/** At most this many folders are read to find them; a larger tree comes back truncated. */
export const MAX_FOLDER_READS = 128

export interface ListedDirectory {
  entries: { name: string; kind: "file" | "directory" }[]
  truncated: boolean
}

export interface FolderListing {
  /** Slash-separated paths relative to the root, sorted. The root itself (the empty path) is not in it. */
  folders: string[]
  /** True when a limit or a failed read left the list possibly incomplete. */
  truncated: boolean
}

/**
 * Walks a file root breadth first through `list` and returns its folders. The root's own listing
 * must succeed; a folder that cannot be read is skipped and marks the result truncated, so one
 * unreadable folder does not hide the others. A folder whose path the gate would refuse
 * (`checkRelativeFilePath`) is left out: it could never be named in a `file.move`.
 */
export async function listFolders(
  list: (path: string) => Promise<ListedDirectory>
): Promise<FolderListing> {
  const pending = [""]
  const folders: string[] = []
  let reads = 0
  let truncated = false
  while (pending.length > 0 && reads < MAX_FOLDER_READS) {
    const directory = pending.shift()
    if (directory === undefined) break
    reads += 1
    let listed: ListedDirectory
    try {
      listed = await list(directory)
    } catch (error) {
      if (directory === "") throw error
      truncated = true
      continue
    }
    if (listed.truncated) truncated = true
    for (const entry of listed.entries) {
      if (entry.kind !== "directory") continue
      const path = directory === "" ? entry.name : `${directory}/${entry.name}`
      try {
        checkRelativeFilePath(path)
      } catch {
        truncated = true
        continue
      }
      if (folders.length >= MAX_FOLDERS) {
        truncated = true
        break
      }
      folders.push(path)
      pending.push(path)
    }
  }
  if (pending.length > 0) truncated = true
  return { folders: folders.sort(), truncated }
}
