import { realpathSync } from "node:fs"

// Homebrew resolves the running node to `/opt/homebrew/Cellar/node/<version>/bin/node`, and
// `brew upgrade node` deletes that directory. A LaunchAgent that embeds the versioned path then
// fails to start (#1221), so installers embed the stable symlink Homebrew keeps pointing at the
// current version, provided it is the binary that is running now.
const STABLE_CANDIDATES = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]

type Resolve = (path: string) => string

/** The path to write into a LaunchAgent for the running node. */
export function stableNodePath(
  execPath: string = process.execPath,
  realpath: Resolve = realpathSync
): string {
  if (!execPath.includes("/Cellar/")) return execPath
  for (const candidate of STABLE_CANDIDATES) {
    try {
      if (realpath(candidate) === realpath(execPath)) return candidate
    } catch {
      // The candidate does not exist here; try the next.
    }
  }
  return execPath
}
