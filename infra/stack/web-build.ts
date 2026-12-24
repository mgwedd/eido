// The copy of the web build a prod stack serves. `next build` empties `.next` before it writes it,
// so a web process serving `.next` breaks while a build runs and stays broken when that build fails.
// Prod therefore serves `.next-live`: a finished build is copied beside it (`stage`) while the old
// web still runs, and put in its place (`swap`) once that web has stopped.
import { constants, cpSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"

/** What `EIDO_WEB_DIST_DIR` names for a prod web; next.config.ts reads it. */
export const WEB_LIVE_DIR = ".next-live"
const STAGED_DIR = ".next-staged"

export type WebBuild = {
  /** Copies the finished build beside the one being served. Throws when it cannot, and changes nothing that runs. */
  stage: () => void
  /** Puts the staged copy in place; call it once web has stopped. */
  swap: () => void
}

export function webBuild(webDir: string): WebBuild {
  const built = join(webDir, ".next")
  const staged = join(webDir, STAGED_DIR)
  const live = join(webDir, WEB_LIVE_DIR)
  // Next's build cache and `next dev`'s output are not served.
  const unserved = new Set([join(built, "cache"), join(built, "dev")])
  return {
    stage: () => {
      rmSync(staged, { recursive: true, force: true })
      cpSync(built, staged, {
        recursive: true,
        // Links in the build are relative and the copy sits at the same depth, so they still resolve.
        verbatimSymlinks: true,
        mode: constants.COPYFILE_FICLONE,
        filter: (source) => !unserved.has(source),
      })
    },
    swap: () => {
      rmSync(live, { recursive: true, force: true })
      renameSync(staged, live)
    },
  }
}
