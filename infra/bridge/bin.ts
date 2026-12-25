// Entry point: hands process.argv, the real launchctl, the filesystem, TCP and the stack's settings to
// main(). The resolve hook comes first, as in stack/bin.ts: settings.ts reaches @eido/schemas.
import "../ts-hooks.ts"
import { execFile, spawn } from "node:child_process"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { stableNodePath } from "../node-path.ts"
import type { RunResult } from "./cli.ts"

const { main } = await import("./cli.ts")
const { readGreetingOverTcp } = await import("./health.ts")
const { startTlsCertificate } = await import("./trust.ts")
const { stackEffects } = await import("../stack/effects.ts")
const { stackDirOf } = await import("../stack/config.ts")
const { listenersOn } = await import("../stack/ports.ts")
const settings = await import("../stack/settings.ts")

const launchctl = (args: readonly string[]) =>
  new Promise<RunResult>((resolve) => {
    execFile("launchctl", [...args], (error, stdout, stderr) => {
      const code =
        error === null ? 0 : typeof error.code === "number" ? error.code : 1
      resolve({ code, stdout, stderr: stderr || (error?.message ?? "") })
    })
  })

if (process.getuid === undefined) {
  console.error("bridge: launchd is macOS only")
  process.exit(1)
}

const stack = stackEffects()
const stackEnv = settings.stackSettingsPath(
  stack.env,
  stack.home,
  stack.platform
)
const readSaved = () =>
  settings.readStackSettings(stack.files, stackEnv, stack.platform)
const savedOrExit = () => {
  try {
    return readSaved()
  } catch (error) {
    console.error(
      `FAIL: ${error instanceof Error ? error.message : String(error)}`
    )
    return process.exit(1)
  }
}

process.exitCode = await main(process.argv.slice(2), {
  launchctl,
  readGreeting: readGreetingOverTcp,
  fs: {
    exists: existsSync,
    mkdir: (path) => void mkdirSync(path, { recursive: true }),
    writeFile: (path, text) => writeFileSync(path, text, { mode: 0o644 }),
    remove: (path) => rmSync(path),
  },
  env: settings.applyStackSettings(process.env, savedOrExit()),
  trust: {
    listeners: (port) => listenersOn(stack.exec, port, stack.platform),
    // Apple's own, whatever the path says.
    codesign: (args) => stack.exec("/usr/bin/codesign", args),
    certificate: (port) => startTlsCertificate(port),
    read: stack.files.read,
    write: stack.files.replace,
    remove: stack.files.remove,
    certificatePath: join(
      stackDirOf(stack.platform, stack.env, stack.home),
      "bridge-cert.pem"
    ),
    // Read again: something else can have been saved since this began.
    saveSettings: (changes) =>
      settings.writeStackSettings(
        stack.files,
        stackEnv,
        settings.validateSettings({ ...readSaved(), ...changes }),
        stack.platform
      ),
    reload: () =>
      new Promise((resolve) => {
        const child = spawn(
          stableNodePath(),
          [
            "--disable-warning=ExperimentalWarning",
            fileURLToPath(new URL("../stack/bin.ts", import.meta.url)),
            "reload",
          ],
          { stdio: "inherit" }
        )
        child.once("exit", (code) => resolve(code ?? 1))
        child.once("error", () => resolve(1))
      }),
  },
  home: homedir(),
  uid: process.getuid(),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
})
