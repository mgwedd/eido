import { spawnSync } from "node:child_process"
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
})
