import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseEnv } from "node:util"
import { afterEach, describe, expect, test } from "vitest"
import {
  agentSocket,
  authorizeReport,
  defaultInstallDir,
  installEventKitHelper,
  nextSteps,
  parseArgs,
  pinLines,
  stackEnvPath,
} from "./install-eventkit-helper.ts"

const dirs: string[] = []
function temp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "eido-install-eventkit-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    // The installed binary is 0500; make the tree removable.
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  }
})

// SHA-256 of the ASCII bytes "abc", from the FIPS 180 test vector.
const ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"

describe("install-eventkit-helper", () => {
  test("installs eido-helper read-only for its owner in a private directory and returns its pin", () => {
    const work = temp()
    const source = path.join(work, "built")
    writeFileSync(source, "abc")
    const dir = path.join(work, "helper")
    const install = installEventKitHelper(source, dir)
    expect(install.path).toBe(path.join(dir, "eido-helper"))
    expect(install.sha256).toBe(ABC)
    expect(readFileSync(install.path, "utf8")).toBe("abc")
    expect(statSync(install.path).mode & 0o777).toBe(0o500)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  test("replaces an earlier install and a stale read-only staged copy", () => {
    const work = temp()
    const dir = path.join(work, "helper")
    const first = path.join(work, "first")
    writeFileSync(first, "old")
    installEventKitHelper(first, dir)
    writeFileSync(path.join(dir, "eido-helper.new"), "stale")
    chmodSync(path.join(dir, "eido-helper.new"), 0o500)
    const second = path.join(work, "second")
    writeFileSync(second, "abc")
    const install = installEventKitHelper(second, dir)
    expect(readFileSync(install.path, "utf8")).toBe("abc")
    expect(install.sha256).toBe(ABC)
  })

  test("refuses a relative directory", () => {
    const work = temp()
    const source = path.join(work, "built")
    writeFileSync(source, "abc")
    expect(() => installEventKitHelper(source, "helper")).toThrow(
      "must be an absolute path"
    )
  })

  test("refuses a directory that group or others can write", () => {
    const work = temp()
    const source = path.join(work, "built")
    writeFileSync(source, "abc")
    const open = path.join(work, "open")
    mkdirSync(open)
    chmodSync(open, 0o777)
    expect(() => installEventKitHelper(source, open)).toThrow(
      "writable by group or others"
    )
  })

  test("prints stack.env lines that keep a path with a space whole", () => {
    const install = {
      path: "/Users/o/Library/Application Support/eido-dev/helper/eido-helper",
      sha256: ABC,
    }
    expect(parseEnv(pinLines(install))).toEqual({
      EIDO_EVENTKIT_HELPER: install.path,
      EIDO_EVENTKIT_HELPER_SHA256: ABC,
    })
  })

  test("defaults to the dev stack's directory from the README", () => {
    expect(defaultInstallDir("/Users/o")).toBe(
      "/Users/o/Library/Application Support/eido-dev/helper"
    )
  })

  test("puts stack.env in the dev stack's directory unless EIDO_STACK_DIR moves it", () => {
    expect(stackEnvPath("/Users/o", {})).toBe(
      "/Users/o/Library/Application Support/eido-dev/stack.env"
    )
    expect(stackEnvPath("/Users/o", { EIDO_STACK_DIR: "/var/stack" })).toBe(
      "/var/stack/stack.env"
    )
  })

  test("puts the agent's socket under the stack's run directory", () => {
    expect(agentSocket("/Users/o", {})).toBe(
      "/Users/o/Library/Application Support/eido-dev/run/eventkit-helper/helper.sock"
    )
    expect(agentSocket("/Users/o", { EIDO_STACK_DIR: "/var/stack" })).toBe(
      "/var/stack/run/eventkit-helper/helper.sock"
    )
  })

  test("next steps name the stack.env path and send the grant through --authorize", () => {
    const steps = nextSteps(
      "/Users/o/Library/Application Support/eido-dev/stack.env"
    )
    expect(steps).toContain(
      "in /Users/o/Library/Application Support/eido-dev/stack.env,"
    )
    expect(steps).toContain("pnpm install:eventkit-helper --authorize")
    expect(steps).toContain("pnpm stack:gate connect apple-eventkit")
  })

  test("reads --authorize and an install directory", () => {
    expect(parseArgs([])).toEqual({ authorize: false, installDir: undefined })
    expect(parseArgs(["/opt/h"])).toEqual({
      authorize: false,
      installDir: "/opt/h",
    })
    expect(parseArgs(["--authorize", "/opt/h"])).toEqual({
      authorize: true,
      installDir: "/opt/h",
    })
  })

  test("refuses an unknown flag or a second directory", () => {
    expect(() => parseArgs(["--force"])).toThrow(/usage:/)
    expect(() => parseArgs(["/a", "/b"])).toThrow(/usage:/)
    expect(() => parseArgs(["--authorize", "--authorize"])).toThrow(/usage:/)
  })

  test("reports each grant and says where to allow a refused one", () => {
    expect(authorizeReport({ calendars: true, reminders: true })).toBe(
      "Calendars: allowed\nReminders: allowed"
    )
    const refused = authorizeReport({ calendars: true, reminders: false })
    expect(refused).toContain("Reminders: refused")
    expect(refused).toContain("System Settings, Privacy & Security")
  })
})
