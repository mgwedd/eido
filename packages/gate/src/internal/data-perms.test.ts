import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { secureDatabase, secureDataDir } from "./data-perms"

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "eido-gate-perms-"))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const unix = it.skipIf(process.platform === "win32")

const mode = (path: string): number => statSync(path).mode & 0o777

// Windows has no such modes: there the user's own profile folder keeps others out.
unix(
  "closes a data folder that was open to others, and creates a missing one closed",
  () => {
    const old = join(root, "gate")
    mkdirSync(old)
    chmodSync(old, 0o755)
    const fresh = join(root, "a", "b")
    for (const dir of [old, fresh]) secureDataDir(dir)
    expect([old, fresh].map(mode)).toEqual([0o700, 0o700])
  }
)

unix(
  "closes a database and the files SQLite keeps beside it, and creates a missing one closed",
  () => {
    const db = join(root, "x.db")
    const files = ["", "-wal", "-shm", "-journal"].map((end) => `${db}${end}`)
    for (const file of files) {
      writeFileSync(file, "")
      chmodSync(file, 0o666)
    }
    const fresh = join(root, "fresh.db")
    secureDatabase(db)
    secureDatabase(fresh)
    expect(files.map(mode)).toEqual([0o600, 0o600, 0o600, 0o600])
    expect(mode(fresh)).toBe(0o600)
  }
)
