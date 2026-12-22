// Entry point: hands process.argv and real processes, files and fetch to main().
import { execFile, spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { setTimeout as sleep } from "node:timers/promises"

import { main, reachesLoopback } from "./shortcut.ts"

process.exitCode = await main(process.argv.slice(2), {
  platform: process.platform,
  uid: process.getuid?.() ?? -1,
  home: homedir(),
  run: (bin, args, input) =>
    new Promise((resolve) => {
      const child = execFile(
        bin,
        [...args],
        { timeout: 30_000 },
        (error, stdout, stderr) => {
          const code =
            error === null ? 0 : typeof error.code === "number" ? error.code : 1
          resolve({ code, stdout, stderr: stderr || (error?.message ?? "") })
        }
      )
      child.stdin?.on("error", () => undefined) // the command may exit without reading its input
      child.stdin?.end(input ?? "")
    }),
  runAttached: (bin, args) =>
    new Promise((resolve) => {
      const child = spawn(bin, [...args], { stdio: "inherit" })
      child.once("error", () => resolve(1))
      child.once("exit", (code) => resolve(code ?? 1))
    }),
  exists: existsSync,
  realPath: (path) => (existsSync(path) ? realpathSync(path) : undefined),
  makePrivateDir: (path) => {
    mkdirSync(path, { recursive: true, mode: 0o700 })
  },
  writeFile: (path, text) => writeFileSync(path, text, { mode: 0o644 }),
  remove: (path) => rmSync(path, { recursive: true, force: true }),
  head: async (url) => {
    const reply = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    })
    await reply.body?.cancel()
    return {
      status: reply.status,
      location: reply.headers.get("location") ?? undefined,
    }
  },
  reachesLoopback: (host) => reachesLoopback(host),
  sleep: (ms) => sleep(ms),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
})
