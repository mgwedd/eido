import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, it, vi } from "vitest"

import { stackEffects } from "./effects.ts"

const dir = mkdtempSync(join(tmpdir(), "eido-effects-"))

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

it.skipIf(process.platform === "win32")(
  "builds without telling anyone",
  async () => {
    const seen = join(dir, "seen")
    const pnpm = join(dir, "pnpm")
    writeFileSync(
      pnpm,
      `#!/bin/sh\necho "$* telemetry-off=$TURBO_TELEMETRY_DISABLED" > '${seen}'\n`
    )
    chmodSync(pnpm, 0o700)
    vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`)
    vi.stubEnv("npm_execpath", undefined)
    vi.stubEnv("TURBO_TELEMETRY_DISABLED", undefined)
    expect(await stackEffects().build()).toBe(0)
    expect(readFileSync(seen, "utf8")).toBe("turbo run build telemetry-off=1\n")
  }
)
