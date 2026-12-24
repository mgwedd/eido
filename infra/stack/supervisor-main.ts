// Entry point for `pnpm stack:supervisor`: the real effects, the socket, and a clean stop. With
// `--start-stack` (how the login agent com.eido.stack runs it, #629) it first runs `stack boot`,
// which starts the prod stack unless a stack process already runs, and exits 1 when that fails,
// so launchd tries again after its throttle. It then runs `stack heal` every minute, which starts
// again whatever crashed (a stack stopped with `stack:stop` stays stopped). An update that was cut
// off is finished before anything is started (infra/update, ADR 0024).
import { unlinkSync } from "node:fs"
import { join } from "node:path"

import { llamaEffects } from "../llama/effects.ts"
import { waitForTurn } from "../update/turn.ts"
import { supervisorUpdates } from "../update/wiring.ts"
import { main as stackMain } from "./cli.ts"
import { logDirOf } from "./config.ts"
import { stackEffects } from "./effects.ts"
import { diskLogFile } from "./log-file.ts"
import { settingNames, supervisorLog } from "./log-lines.ts"
import { createSupervisor, supervisorSocketPath } from "./supervisor.ts"
import { serveSupervisor, writeAtomic } from "./supervisor-server.ts"

/** How often the login agent's supervisor checks for a crashed process, and for an update. */
const HEAL_INTERVAL_MS = 60_000

const uid = process.getuid?.()
if (process.platform === "win32" || uid === undefined) {
  console.error(
    "FAIL: the stack supervisor runs on macOS and Linux only (ADR 0013)"
  )
  process.exit(1)
}

const stack = stackEffects()
// JSONL records in supervisor.log (#1162); the readable form goes to stdout, which launchd keeps.
const records = supervisorLog({
  file: diskLogFile(
    join(logDirOf(stack.platform, stack.env, stack.home), "supervisor.log")
  ),
  now: () => new Date(),
  echo: (line) => console.log(line),
})
records.event("started", {
  pid: process.pid,
  startStack: process.argv.includes("--start-stack"),
  settings: settingNames(stack.env),
})
const startStack = process.argv.includes("--start-stack")
const log = records.line
const updates = supervisorUpdates({ stack, uid, log })
if (startStack) {
  await waitForTurn({
    turn: stack.updateTurn,
    recover: updates.recover,
    sleep: stack.clock.sleep,
    log,
  })
  const code = await stackMain(["boot"], stack)
  if (code !== 0) process.exit(1)
}
const supervisor = createSupervisor({
  stack: { ...stack, out: log, err: log },
  llama: { ...llamaEffects(), out: log, err: log },
  uid,
  pid: process.pid,
  writeSettings: writeAtomic,
  updates: updates.routes,
  log,
})
const path = supervisorSocketPath(stack)
const server = await serveSupervisor(supervisor, path, uid)
records.event("listening")

// One heal at a time: a start runs the build first and can take longer than the interval.
let healing = false
const healTimer = startStack
  ? setInterval(() => {
      if (healing) return
      healing = true
      void stackMain(["heal"], { ...stack, out: log, err: log })
        .catch((error: unknown) => {
          log(`heal: ${error instanceof Error ? error.message : String(error)}`)
        })
        .finally(() => {
          healing = false
        })
    }, HEAL_INTERVAL_MS)
  : undefined

const updateTimer = setInterval(() => {
  try {
    updates.routes.tick()
  } catch (error) {
    log(`update: ${error instanceof Error ? error.message : String(error)}`)
  }
}, HEAL_INTERVAL_MS)

const stop = () => {
  records.event("stopped")
  clearInterval(updateTimer)
  if (healTimer !== undefined) clearInterval(healTimer)
  server.close()
  try {
    unlinkSync(path)
  } catch {
    // Already gone.
  }
  process.exit(0)
}
process.once("SIGTERM", stop)
process.once("SIGINT", stop)
