// Entry point: hands process.argv and the real effects (effects.ts) to main(), or the whole command
// to the installed version when this is only a checkout (update/hand-over.ts). Run under plain
// `node`, so it loads the resolve hook first: @eido/schemas' sources import relative modules without
// an extension (cli.ts reaches them through settings.ts), which Node resolves only with the hook,
// and the hook has to be registered before those modules are linked, hence the dynamic imports.
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import "../ts-hooks.ts"
import { installedVersion, readText } from "../update/files.ts"
import { installedBin, isSplitPlane, routeOf } from "../update/hand-over.ts"
import { appLayout } from "../update/layout.ts"
import { logDirOf, platformOf, stackDirOf } from "./config.ts"

const argv = process.argv.slice(2)
const platform = platformOf(process.platform)
const stackDir = stackDirOf(platform, process.env, homedir())
const layout = appLayout(stackDir, logDirOf(platform, process.env, homedir()))

async function run(): Promise<number> {
  const route = routeOf({
    argv,
    repoRoot: join(import.meta.dirname, "..", ".."),
    platform,
    split: isSplitPlane(process.env, readText(join(stackDir, "stack.env"))),
    current: () => installedVersion(layout, process.getuid?.() ?? -1),
  })
  if (route === "installed") {
    const { spawn } = await import("node:child_process")
    return await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          installedBin(layout),
          ...argv,
        ],
        { stdio: "inherit" }
      )
      // Ctrl-C reaches both; this one waits for the other's own ending.
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
        process.on(signal, () => undefined)
      child.once("exit", (code) => resolve(code ?? 1))
      child.once("error", () => resolve(127))
    })
  }
  const { stackEffects } = await import("./effects.ts")
  const stack = stackEffects()
  if (route === "update" || argv[0] === "trial") {
    const { updateMain } = await import("../update/wiring.ts")
    const own = argv[0] === "update" || argv[0] === "trial"
    return await updateMain(own ? argv : ["update"], stack)
  }
  const { main } = await import("./cli.ts")
  return await main(argv, stack)
}

try {
  process.exitCode = await run()
} catch (error) {
  console.error(
    `FAIL: ${
      // A fresh clone has none of the packages, and the stack's own words are in one of them.
      existsSync(join(import.meta.dirname, "..", "node_modules"))
        ? error instanceof Error
          ? error.message
          : String(error)
        : "eido's own parts are not installed yet. Run pnpm stack:bootstrap; after a git pull, pnpm stack:update."
    }`
  )
  process.exitCode = 1
}
