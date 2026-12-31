import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { OLD } from "./test-support.ts"
import {
  adoptWebEnv,
  isBuilt,
  isFinished,
  isPrebuilt,
  linkWebEnv,
  markBuilt,
  markUnfinished,
  webSettings,
} from "./version.ts"

let dir: string
let version: string
let webEnv: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-version-"))
  version = join(dir, "app", "versions", OLD)
  webEnv = join(dir, "web.env.local")
  mkdirSync(join(version, "node_modules"), { recursive: true })
  mkdirSync(join(version, "apps", "web"), { recursive: true })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe.skipIf(process.platform === "win32")("a version's directory", () => {
  it("counts as built once it is marked, until the web settings change", () => {
    expect(isBuilt(version, webEnv)).toBe(false)
    expect(isFinished(version)).toBe(false)
    const before = webSettings(webEnv)
    markBuilt(version, before)
    expect(isPrebuilt(version, webEnv, false)).toBe(true)
    writeFileSync(webEnv, "AUTH0_DOMAIN=example.invalid")
    expect(isPrebuilt(version, webEnv, false)).toBe(false)
    // An update that goes back starts it as it was, and does not build first.
    expect(isPrebuilt(version, webEnv, true)).toBe(true)
    // Changed while it was built: the build may have read either.
    markBuilt(version, before)
    expect(isBuilt(version, webEnv)).toBe(false)
    markUnfinished(version)
    expect(isPrebuilt(version, webEnv, true)).toBe(false)
  })

  it("is never prebuilt when it is a checkout", () => {
    const checkout = join(dir, "dev")
    mkdirSync(join(checkout, "node_modules"), { recursive: true })
    markBuilt(checkout, webSettings(webEnv))
    expect(isBuilt(checkout, webEnv)).toBe(true)
    expect(isPrebuilt(checkout, webEnv, true)).toBe(false)
  })

  it("reads the web settings through a link that may point at nothing yet", () => {
    linkWebEnv(version, webEnv)
    linkWebEnv(version, webEnv)
    const link = join(version, "apps", "web", ".env.local")
    expect(readlinkSync(link)).toBe(webEnv)
    writeFileSync(webEnv, "A=1")
    expect(readFileSync(link, "utf8")).toBe("A=1")
  })

  it("takes a checkout's settings over once, and never a link's", () => {
    const checkout = join(dir, "dev")
    const own = join(checkout, "apps", "web", ".env.local")
    adoptWebEnv(checkout, webEnv)
    mkdirSync(join(checkout, "apps", "web"), { recursive: true })
    symlinkSync("/etc/hostname", own)
    adoptWebEnv(checkout, webEnv)
    expect(() => lstatSync(webEnv)).toThrow()
    rmSync(own)
    writeFileSync(own, "A=1", { mode: 0o644 })
    adoptWebEnv(checkout, webEnv)
    expect(statSync(webEnv).mode & 0o777).toBe(0o600)
    writeFileSync(own, "A=2")
    adoptWebEnv(checkout, webEnv)
    expect(readFileSync(webEnv, "utf8")).toBe("A=1")
  })
})
