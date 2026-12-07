import { spawnSync } from "node:child_process"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

// The entry point runs under plain node, as `pnpm llama` does. Before the resolve hook was loaded
// first, it died on @eido/schemas' extensionless imports with ERR_MODULE_NOT_FOUND (#813).
describe("llama bin", () => {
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
    expect(run.stderr).toContain("usage: llama verify|verify-archive")
    expect(run.status).toBe(2)
  }, 30_000)
})
