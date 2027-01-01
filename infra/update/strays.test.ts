import { spawn, type ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { stackEffects } from "../stack/effects.ts"
import { stopDepsOf } from "../stack/cli.ts"
import { openElsewhere, stopStrays } from "./strays.ts"

let dir: string
let path: string
const children: ChildProcess[] = []
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-strays-"))
  path = join(dir, "eido.db")
  const db = new DatabaseSync(path)
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (text TEXT)")
  db.close()
})
afterEach(() => {
  for (const { pid } of children.splice(0))
    try {
      if (pid !== undefined) process.kill(-pid, "SIGKILL")
    } catch {
      // It was stopped.
    }
  rmSync(dir, { recursive: true, force: true })
})

/** A process of its own group that has the database open, started by the program at `file`. */
async function holder(
  file: string,
  port = 0,
  opens = port === 0
): Promise<ChildProcess> {
  mkdirSync(join(dir, file, ".."), { recursive: true })
  writeFileSync(
    join(dir, file),
    `import { DatabaseSync } from "node:sqlite"
     import { createServer } from "node:net"
     const db = ${String(opens)} ? new DatabaseSync(process.argv[2]) : undefined
     db?.exec("INSERT INTO notes VALUES ('open')")
     createServer().listen(${String(port)}, "127.0.0.1", () => console.log("open"))
     setInterval(() => db, 1000)`
  )
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", join(dir, file), path],
    { detached: true, stdio: ["ignore", "pipe", "inherit"] }
  )
  children.push(child)
  await new Promise((resolve) => child.stdout.once("data", resolve))
  return child
}
const gone = (child: ChildProcess) =>
  new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve(true)
    else child.once("exit", () => resolve(true))
  })

const stack = stackEffects()
const said: string[] = []
const stop = (port = 1) =>
  stopStrays(
    {
      ...stack,
      ...stopDepsOf(stack),
      out: (line) => said.push(line),
    },
    {
      processes: (["gate", "core", "web"] as const).map((name) => ({
        name,
        cwd: dir,
        command: "node",
        args: [],
        env: {},
        port,
        healthUrl: "",
        marker: name === "web" ? "next" : "src/main.ts",
        readyTimeoutMs: 1,
      })),
    },
    join(dir, "app", "versions"),
    [path, join(dir, "never.db")]
  )

describe.skipIf(process.platform === "win32")(
  "a part of eido without a pid file",
  () => {
    it("is found by the database it has open, and stopped", async () => {
      expect(await openElsewhere(stack.exec, [path])).toEqual([])
      expect(await openElsewhere(stack.exec, [join(dir, "no.db")])).toEqual([])
      const gate = await holder("src/main.ts")
      const [open = ""] = await openElsewhere(stack.exec, [path])
      expect(open).toContain(`pid ${String(gate.pid)}`)
      await stop()
      await gone(gate)
      expect(await openElsewhere(stack.exec, [path])).toEqual([])
      expect(said.join("\n")).toContain("ran without a pid file: stopped")
    })

    it("is not somebody else's program, which is named and left alone", async () => {
      const other = await holder("backup.ts")
      await stop()
      expect(other.exitCode).toBeNull()
      expect((await openElsewhere(stack.exec, [path])).join()).toContain(
        String(other.pid)
      )
    })

    it("is found by what started it before it has a port or a database open", async () => {
      const file = "infra/stack/log-pipe.ts"
      const other = await holder(`elsewhere/${file}`, 0, false)
      const gate = await holder(`app/versions/1/${file}`, 0, false)
      await stop()
      await gone(gate)
      expect(other.exitCode).toBeNull()
      expect(other.signalCode).toBeNull()
    })

    it("is found by its port when eido's own starter leads it, and only then", async () => {
      const port = 20_000 + Math.floor(Math.random() * 20_000)
      const other = await holder("next/dist/bin/next.ts", port)
      await stop(port)
      expect(other.exitCode).toBeNull()
      process.kill(-(other.pid ?? 0), "SIGKILL")
      await gone(other)
      const web = await holder("infra/stack/log-pipe.ts", port)
      await stop(port)
      await gone(web)
    })
  }
)
