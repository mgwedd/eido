import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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

import {
  createWhole,
  installedVersion,
  look,
  makeApp,
  pointCurrent,
  readText,
  writeWhole,
} from "./files.ts"
import { appLayout, type AppLayout } from "./layout.ts"
import { NEW, OLD } from "./test-support.ts"

let dir: string
let layout: AppLayout
const uid = process.getuid?.() ?? -1
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-files-"))
  layout = appLayout(dir, dir)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe.skipIf(process.platform === "win32")("the update's files", () => {
  it("replaces a file whole, private, and leaves nothing beside it", () => {
    const path = join(dir, "a.json")
    writeFileSync(path, "old", { mode: 0o644 })
    writeWhole(path, "new")
    expect(readText(path)).toBe("new")
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(["a.json"])
    expect(readText(join(dir, "none"))).toBeUndefined()
  })

  it("keeps the old file and cleans up when it cannot replace it", () => {
    const path = join(dir, "taken")
    mkdirSync(join(path, "full"), { recursive: true })
    expect(() => writeWhole(path, "new")).toThrow()
    expect(readdirSync(dir)).toEqual(["taken"])
  })

  it("creates a file once, whoever comes second", () => {
    const path = join(dir, "journal")
    expect(createWhole(path, "first")).toBe(true)
    expect(createWhole(path, "second")).toBe(false)
    expect(readFileSync(path, "utf8")).toBe("first")
    expect(readdirSync(dir)).toEqual(["journal"])
    expect(() => createWhole(join(dir, "none", "x"), "")).toThrow()
  })

  it("moves current from one version to the next, and away", () => {
    makeApp(layout)
    for (const commit of [OLD, NEW]) mkdirSync(join(layout.versions, commit))
    pointCurrent(layout, OLD)
    expect(installedVersion(layout, uid)).toBe(OLD)
    pointCurrent(layout, NEW)
    expect(readlinkSync(layout.current)).toBe(`versions/${NEW}`)
    expect(installedVersion(layout, uid)).toBe(NEW)
    pointCurrent(layout, undefined)
    expect(installedVersion(layout, uid)).toBeUndefined()
    expect(readdirSync(layout.app).sort()).toEqual(["backup", "versions"])
  })

  it("never points current at a version that is not there, or is a link", () => {
    makeApp(layout)
    expect(() => pointCurrent(layout, OLD)).toThrow("no version")
    symlinkSync("/tmp", join(layout.versions, OLD))
    expect(() => pointCurrent(layout, OLD)).toThrow("no version")
    expect(look(layout.current)).toBeUndefined()
  })

  it("makes app/ private, and refuses one that somebody put a link in place of", () => {
    makeApp(layout)
    expect(lstatSync(layout.app).mode & 0o777).toBe(0o700)
    expect(installedVersion(layout, uid)).toBeUndefined()
    expect(() => installedVersion(layout, uid + 1)).toThrow("another user")
    rmSync(layout.app, { recursive: true })
    const elsewhere = join(dir, "elsewhere")
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, layout.app)
    expect(() => installedVersion(layout, uid)).toThrow("is a link")
  })

  it("tells what is at a path without following it", () => {
    writeFileSync(join(dir, "file"), "")
    symlinkSync("file", join(dir, "link"))
    expect(look(join(dir, "file"))?.kind).toBe("file")
    expect(look(join(dir, "link"))).toMatchObject({
      kind: "link",
      target: "file",
    })
    expect(look(dir)?.kind).toBe("directory")
    expect(look("/dev/null")?.kind).toBe("other")
  })
})
