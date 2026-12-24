import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { webBuild } from "./web-build.ts"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-web-build-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** What `next build` leaves for build `id`: its output, its cache, and nothing of an earlier build. */
const build = (id: string) => {
  rmSync(join(dir, ".next"), { recursive: true, force: true })
  for (const [path, text] of [
    ["BUILD_ID", id],
    [`static/${id}.js`, ""],
    ["cache/big", ""],
    ["dev/trace", ""],
  ] as const) {
    mkdirSync(join(dir, ".next", path, ".."), { recursive: true })
    writeFileSync(join(dir, ".next", path), text)
  }
}
const live = (path: string) => join(dir, ".next-live", path)

describe("webBuild", () => {
  it("serves the old build until the swap, and only the new one after it", () => {
    const web = webBuild(dir)
    build("one")
    web.stage()
    web.swap()
    build("two")
    web.stage()
    expect(readFileSync(live("BUILD_ID"), "utf8")).toBe("one")
    expect(existsSync(live("static/one.js"))).toBe(true)
    web.swap()
    expect(readFileSync(live("BUILD_ID"), "utf8")).toBe("two")
    expect(existsSync(live("static/two.js"))).toBe(true)
    expect(existsSync(live("static/one.js"))).toBe(false)
  })

  it("leaves out Next's cache and the dev server's output", () => {
    const web = webBuild(dir)
    build("one")
    web.stage()
    web.swap()
    expect(existsSync(live("cache"))).toBe(false)
    expect(existsSync(live("dev"))).toBe(false)
  })

  it("leaves the build being served alone when there is none to copy", () => {
    const web = webBuild(dir)
    build("one")
    web.stage()
    web.swap()
    rmSync(join(dir, ".next"), { recursive: true })
    expect(() => web.stage()).toThrow("ENOENT")
    expect(readFileSync(live("BUILD_ID"), "utf8")).toBe("one")
  })
})
