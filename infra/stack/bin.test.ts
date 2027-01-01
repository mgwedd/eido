import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

// The entry point runs under plain node, as the root package.json's stack scripts do. Before the
// resolve hook was loaded first, it died on @eido/schemas' extensionless imports and every
// `pnpm stack:*` command failed (#813).
describe("stack bin", () => {
  it("starts under plain node and prints the usage for an unknown command", () => {
    const run = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        join(import.meta.dirname, "bin.ts"),
        "no-such-command",
      ],
      { encoding: "utf8", timeout: 25_000 }
    )
    expect(run.stderr).toContain("usage: stack dev|prod|stop|status")
    expect(run.status).toBe(2)
  }, 30_000)

  it("says what to run in a fresh clone, where no package is installed", () => {
    const dir = mkdtempSync(join(tmpdir(), "eido-fresh-clone-"))
    try {
      const infra = join(import.meta.dirname, "..")
      cpSync(infra, join(dir, "infra"), {
        recursive: true,
        filter: (path) => !/node_modules|coverage|\.turbo/.test(path),
      })
      const run = spawnSync(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          join(dir, "infra", "stack", "bin.ts"),
          "doctor",
        ],
        {
          encoding: "utf8",
          timeout: 25_000,
          env: { ...process.env, HOME: dir, USERPROFILE: dir },
        }
      )
      expect(run.stderr).toBe(
        "FAIL: eido's own parts are not installed yet. Run pnpm stack:bootstrap; after a git pull, pnpm stack:update.\n"
      )
      expect(run.status).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it("a first install puts the packages in before this code is loaded", () => {
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dirname, "../../package.json"), "utf8")
    ) as { scripts: Record<string, string> }
    expect(manifest.scripts["stack:bootstrap"]).toMatch(
      /^pnpm install --frozen-lockfile && node /
    )
  })
})
