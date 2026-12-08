import { withTrace } from "@eido/gate"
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
import { coreLog } from "./log"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-core-log-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const NOW = () => new Date("2030-01-02T09:00:00.000Z")

it("writes core records with ts, level, component, event, trace and redacted fields", () => {
  const path = join(dir, "data-plane.log")
  const log = coreLog(path, NOW)
  log("gmail_synced", { added: 3, subject: "Quarterly plan" })
  withTrace("trace0123456789", () =>
    log("gmail_sync_failed", { reason: "run_failed" })
  )
  expect(readFileSync(path, "utf8")).toBe(
    '{"ts":"2030-01-02T09:00:00.000Z","level":"info","component":"core","event":"gmail_synced","added":3,"subject":"[redacted]"}\n' +
      '{"ts":"2030-01-02T09:00:00.000Z","level":"error","component":"core","event":"gmail_sync_failed","trace":"trace0123456789","reason":"run_failed"}\n'
  )
  if (process.platform !== "win32")
    expect(statSync(path).mode & 0o777).toBe(0o600)
})

it("keeps a 6-day-old record and drops an 8-day-old one when it opens", () => {
  const path = join(dir, "data-plane.log")
  const eight = '{"at":"2029-12-25T09:00:00.000Z","event":"old"}'
  const six = '{"ts":"2029-12-27T09:00:00.000Z","event":"recent"}'
  writeFileSync(path, `${eight}\n${six}\n`)
  coreLog(path, NOW)
  expect(readFileSync(path, "utf8")).toBe(`${six}\n`)
})

it("tightens an existing world-readable log to 0600", () => {
  if (process.platform === "win32") return
  const path = join(dir, "data-plane.log")
  writeFileSync(path, "")
  chmodSync(path, 0o644)
  coreLog(path, NOW)("started")
  expect(statSync(path).mode & 0o777).toBe(0o600)
})
