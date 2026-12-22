import { spawnSync } from "node:child_process"
import { expect, it } from "vitest"

// The files Node runs as they are, the way the gate starts them: this is what shows that the
// SDK loads outside a bundler. A link that is not one is refused before anything is sent.
it("runs under Node and answers on standard output only", () => {
  const run = spawnSync(
    process.execPath,
    ["--import", "./src/sdk-hooks.ts", "./src/main.ts"],
    {
      cwd: new URL("..", import.meta.url),
      env: {},
      input: `${JSON.stringify({ op: "open", url: "https://example.invalid/#x" })}\n`,
      encoding: "utf8",
      timeout: 30_000,
    }
  )
  expect(run.stdout).toBe(
    `${JSON.stringify({ ok: false, code: "bad_link" })}\n`
  )
  expect(run.status).toBe(0)
}, 40_000)
