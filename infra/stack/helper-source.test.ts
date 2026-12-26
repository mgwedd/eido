import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, beforeEach, expect, it } from "vitest"

import {
  HELPER_SOURCES,
  helperSourceHash,
  recordHelperSource,
  type HelperName,
} from "./helper-source.ts"

let root: string
const put = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "eido-helper-source-"))
  put("packages/gate/native/file-helper/Cargo.toml", "a")
  put("packages/gate/native/file-helper/Cargo.lock", "b")
  put("packages/gate/native/file-helper/rust-toolchain.toml", "c")
  put("packages/gate/native/file-helper/src/main.rs", "fn main() {}")
  put("packages/gate/native/file-helper/src/deep/x.rs", "x")
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it("changes with a source's text and its name, and with nothing else", () => {
  const hash = () => helperSourceHash(root, "eido-file-helper")
  const first = hash()
  put("packages/gate/native/file-helper/README.md", "words")
  expect(hash()).toBe(first)
  put("packages/gate/native/file-helper/src/deep/x.rs", "y")
  const second = hash()
  expect(second).not.toBe(first)
  put("packages/gate/native/file-helper/src/deep/x.rs", "x")
  expect(hash()).toBe(first)
  rmSync(join(root, "packages/gate/native/file-helper/src/deep/x.rs"))
  put("packages/gate/native/file-helper/src/deep/z.rs", "x")
  expect(hash()).not.toBe(first)
})

it("is recorded beside the binary, readable by the owner alone", () => {
  const binary = join(root, "eido-file-helper")
  recordHelperSource(binary, root, "eido-file-helper")
  expect(readFileSync(`${binary}.source`, "utf8")).toBe(
    `${helperSourceHash(root, "eido-file-helper")}\n`
  )
  // Windows has no mode bits.
  if (process.platform !== "win32")
    expect(statSync(`${binary}.source`).mode & 0o777).toBe(0o600)
})

it("names sources that are in the repo, for every helper", () => {
  const repo = join(import.meta.dirname, "..", "..")
  for (const helper of Object.keys(HELPER_SOURCES) as HelperName[])
    expect(helperSourceHash(repo, helper)).toMatch(/^[0-9a-f]{64}$/)
})
