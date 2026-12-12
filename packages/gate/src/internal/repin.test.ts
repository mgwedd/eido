import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { autoPinManifest } from "./connectors"
import { openControlDb } from "./control-db"
import { readReviewedManifest, REVIEWED_MANIFEST_DIR } from "./repin"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-repin-"))
  mkdirSync(join(dir, REVIEWED_MANIFEST_DIR))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe("readReviewedManifest", () => {
  it("returns the parsed file for the named connector", () => {
    writeFileSync(
      join(dir, REVIEWED_MANIFEST_DIR, "files.json"),
      JSON.stringify({ name: "files" })
    )
    expect(readReviewedManifest(dir, "files")).toEqual({ name: "files" })
  })

  it("falls back to the committed manifest when no file is placed", () => {
    expect(readReviewedManifest(dir, "files")).toMatchObject({
      name: "files",
      version: 1,
    })
  })

  it("returns undefined when neither a file nor a committed manifest exists", () => {
    expect(readReviewedManifest(dir, "notes")).toBeUndefined()
    expect(readReviewedManifest(dir, "constructor")).toBeUndefined()
  })

  it("returns null for a file that is not JSON", () => {
    writeFileSync(join(dir, REVIEWED_MANIFEST_DIR, "files.json"), "{nope")
    expect(readReviewedManifest(dir, "files")).toBeNull()
  })

  it("never reads outside the directory", () => {
    writeFileSync(join(dir, "secret.json"), JSON.stringify({ leaked: true }))
    expect(readReviewedManifest(dir, "../secret")).toBeUndefined()
    expect(readReviewedManifest(dir, "a/b")).toBeUndefined()
  })
})

describe("committed manifests with owner-specific core configuration", () => {
  const NAMES = ["proton-mail", "proton-calendar", "simplefin"]
  // These cases open a control db on disk and sign. Locally that takes milliseconds, but a loaded
  // Windows runner stalled one past Vitest's 5 s default (#1045), so each carries 30 s.

  it.each(NAMES)(
    "%s is pinned unsigned on first enable as a repo manifest (#1218)",
    (name) => {
      const db = openControlDb(join(dir, "control.db"))
      try {
        expect(
          autoPinManifest(db, name, readReviewedManifest(dir, name))
        ).toMatchObject({ ok: true, reason: "repo-manifest" })
        expect(
          db.prepare("SELECT enabled FROM connectors WHERE name = ?").get(name)
        ).toEqual({ enabled: 1 })
      } finally {
        db.close()
      }
    },
    30_000
  )
})
