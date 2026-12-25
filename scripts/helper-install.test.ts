import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, expect, test } from "vitest"
import { sourceRoot } from "./helper-install.ts"
import { stackHere } from "./helper-install.test-support.ts"

const COMMIT = "a".repeat(40)
let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "eido-source-root-")))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Puts version `COMMIT` in place, as an update does. */
function install(): string {
  const app = path.join(dir, "app")
  const version = path.join(app, "versions", COMMIT)
  mkdirSync(version, { recursive: true, mode: 0o700 })
  symlinkSync(`versions/${COMMIT}`, path.join(app, "current"))
  return version
}
const here = (settings = "# none\n") => ({
  ...stackHere({ settings, env: { EIDO_STACK_DIR: dir } }).deps,
  uid: process.getuid?.(),
})

test("builds from the checkout until a version is installed", () => {
  expect(sourceRoot("/repo", here())).toBe("/repo")
})

test.skipIf(process.platform === "win32")(
  "builds from the installed version, which the checkout lags behind",
  () => {
    const version = install()
    expect(sourceRoot("/repo", here())).toBe(version)
    expect(sourceRoot(version, here())).toBe(version)
  }
)

test("builds from the checkout on the split plane, which updates in its own way", () => {
  install()
  const split = here()
  expect(
    sourceRoot("/repo", {
      ...split,
      env: { ...split.env, EIDO_STACK_PLANE: "split" },
    })
  ).toBe("/repo")
})
