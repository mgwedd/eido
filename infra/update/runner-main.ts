// Entry point of the update's process (runner.ts): hands process.argv, signals and the real Mac to
// it. Start it only through `startRunner`.
import { spawn, type ChildProcess } from "node:child_process"

import { withStackSettings } from "../stack/cli.ts"
import { logDirOf, stackDirOf } from "../stack/config.ts"
import { stackEffects } from "../stack/effects.ts"
import { realMac } from "./effects.ts"
import { appLayout, versionOf } from "./layout.ts"
import { FRESH, runnerArgs, watchWorker, work, WORKER } from "./runner.ts"
import { hasParts } from "./version.ts"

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

// A log that cannot be written, as on a full disk, must not end what the log is about.
process.stdout.on("error", () => undefined)
process.stderr.on("error", () => undefined)

const abort = new AbortController()
const { platform, env, home, repoRoot } = stackEffects()
const layout = appLayout(
  stackDirOf(platform, env, home),
  logDirOf(platform, env, home)
)
const theMac = () =>
  realMac({
    stack: withStackSettings(stackEffects()),
    layout,
    uid,
    signal: abort.signal,
  })

if (process.argv.includes(WORKER)) {
  // A command that never ends would otherwise keep the process after the update is over.
  process.exit(await work(theMac(), fresh, onStop, () => abort.abort()))
}

let worker: ChildProcess | undefined
onStop(() => void worker?.kill("SIGTERM"))
process.exit(
  await watchWorker({
    fresh,
    start: (first) =>
      new Promise((resolve) => {
        worker = spawn(
          process.execPath,
          runnerArgs(
            // Its own version may be half made again, and then `current` names a whole one.
            versionOf(repoRoot) === undefined || hasParts(repoRoot)
              ? repoRoot
              : layout.current,
            WORKER,
            ...(first ? [FRESH] : [])
          ),
          { stdio: "inherit" }
        )
        worker.once("error", () => resolve(1))
        worker.once("exit", (code) => resolve(code))
      }),
    handOver: () => theMac().loadAgent(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    out: (line) => console.log(line),
  })
)
