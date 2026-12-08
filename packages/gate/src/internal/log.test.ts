import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { fileLog } from "./log"
import { withTrace } from "./trace"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-log-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

it("appends one record per event with ts, level, component, event and trace, owner-only", () => {
  const path = join(dir, "gate.log")
  const log = fileLog(path, () => new Date("2030-01-02T09:00:00.000Z"))
  log("started", { socket: "/s", token: "never-shown" })
  withTrace("trace0123456789", () => log("request.end", { status: 502 }))
  log("stopped", {}, "debug")
  expect(readFileSync(path, "utf8")).toBe(
    '{"ts":"2030-01-02T09:00:00.000Z","level":"info","component":"gate","event":"started","socket":"/s","token":"[redacted]"}\n' +
      '{"ts":"2030-01-02T09:00:00.000Z","level":"error","component":"gate","event":"request.end","trace":"trace0123456789","status":502}\n' +
      '{"ts":"2030-01-02T09:00:00.000Z","level":"debug","component":"gate","event":"stopped"}\n'
  )
  if (process.platform !== "win32") {
    expect(statSync(path).mode & 0o777).toBe(0o600)
  }
})

it("drops records older than seven days when it opens, keeping a 6-day-old one", () => {
  const path = join(dir, "gate.log")
  const eightDays = '{"at":"2029-12-25T09:00:00.000Z","event":"old"}'
  const sixDays = '{"ts":"2029-12-27T09:00:00.000Z","event":"recent"}'
  writeFileSync(path, `${eightDays}\n${sixDays}\n`)
  fileLog(path, () => new Date("2030-01-02T09:00:00.000Z"))
  expect(readFileSync(path, "utf8")).toBe(`${sixDays}\n`)
})

it("tightens an existing log file left world-readable to 0600 when the logger opens it", () => {
  if (process.platform === "win32") return
  const path = join(dir, "gate.log")
  writeFileSync(path, "old\n")
  chmodSync(path, 0o644)
  fileLog(path)("started")
  expect(statSync(path).mode & 0o777).toBe(0o600)
})
