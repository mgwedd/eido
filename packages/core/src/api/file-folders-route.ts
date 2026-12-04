import type { CoreApiError, CoreApiFileFolders } from "@eido/schemas"
import type { FilesFacade } from "../connectors/files/reads"
import { FileError } from "../connectors/files/path"

/** GET /files/folders?root=<id> (#991): the folders of an approved root, for the Folder picker. */
export const FILE_FOLDERS_PATH = "/files/folders"

export type FileFoldersDeps = Pick<FilesFacade, "folders">

export type FileFoldersResult =
  | { ok: true; body: CoreApiFileFolders }
  | { ok: false; code: CoreApiError["error"]["code"]; message: string }

const MAX_ROOT_ID_CHARS = 64

/** Serves the folders of the root named by `?root=`; only roots the gate approved are listed. */
export async function fileFoldersRoute(
  deps: FileFoldersDeps,
  params: URLSearchParams
): Promise<FileFoldersResult> {
  const root = params.get("root")
  if (root === null || root === "" || root.length > MAX_ROOT_ID_CHARS) {
    return { ok: false, code: "bad_request", message: "root is required" }
  }
  try {
    return { ok: true, body: await deps.folders(root) }
  } catch (error) {
    if (error instanceof FileError) {
      if (error.code === "path_not_allowed" || error.code === "not_found")
        return { ok: false, code: "not_found", message: "no such file root" }
      return {
        ok: false,
        code: "gate_unavailable",
        message: "folders unavailable",
      }
    }
    throw error
  }
}
