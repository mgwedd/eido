// Entry point of the update's process (runner.ts): hands process.argv, signals and the real Mac to
// it. Start it only through `startRunner`.
import { spawn } from "node:child_process"

import { withStackSettings } from "../stack/cli.ts"
import { logDirOf, stackDirOf } from "../stack/config.ts"
import { stackEffects } from "../stack/effects.ts"
import { realMac } from "./effects.ts"
import { appLayout } from "./layout.ts"
import { FRESH, watchWorker, work, WORKER } from "./runner.ts"

const uid = process.getuid?.()
if (process.platform === "win32" || uid === undefined) {
  console.error("FAIL: updates of this kind run on macOS and Linux only")
  process.exit(1)
}
const fresh = process.argv.includes(FRESH)
const onStop = (stop: () => void) => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, stop)
}

const abort = new AbortController()
const theMac = () => {
  const stack = withStackSettings(stackEffects())
  return realMac({
    stack,
    layout: appLayout(
      stackDirOf(stack.platform, stack.env, stack.home),
      logDirOf(stack.platform, stack.env, stack.home)
    ),
    uid,
    signal: abort.signal,
  })
}

if (process.argv.includes(WORKER)) {
  // A command that never ends would otherwise keep the process after the update is over.
  process.exit(await work(theMac(), fresh, onStop, () => abort.abort()))
}

process.exit(
  await watchWorker({
    fresh,
    start: (first) =>
      new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [
            ...process.execArgv,
            process.argv[1] ?? "",
            WORKER,
            ...(first ? [FRESH] : []),
          ],
          { stdio: "inherit" }
        )
        onStop(() => child.kill("SIGTERM"))
        child.once("error", () => resolve(1))
        child.once("exit", (code) => resolve(code))
      }),
    handOver: () => theMac().loadAgent(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    out: (line) => console.log(line),
  })
)
