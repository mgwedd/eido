import { describe, expect, it } from "vitest"

import {
  appLayout,
  appProblem,
  currentVersion,
  isCommit,
  stableRoot,
  versionDir,
  versionOf,
  type PathFacts,
} from "./layout.ts"
import { NEW } from "./test-support.ts"

const layout = appLayout("/s", "/logs")
const dir = (change: Partial<PathFacts> = {}): PathFacts => ({
  kind: "directory",
  uid: 501,
  mode: 0o700,
  ...change,
})
const good = (): Record<string, PathFacts> => ({
  "/s/app": dir(),
  "/s/app/versions": dir(),
  "/s/app/repo.git": dir({ mode: 0o755 }),
  "/s/app/current": {
    kind: "link",
    uid: 501,
    mode: 0o777,
    target: `versions/${NEW}`,
  },
  [`/s/app/versions/${NEW}`]: dir({ mode: 0o755 }),
})
const current = (facts: Record<string, PathFacts>) =>
  currentVersion(layout, (path) => facts[path], 501)

describe("version paths", () => {
  it("knows a version directory from a checkout by its place and name", () => {
    expect(versionOf(`/h/Application Support/e/app/versions/${NEW}`)).toBe(NEW)
    for (const other of [
      "/h/dev/eido",
      `/h/versions/${NEW}`,
      `/h/app/versions/${NEW}/infra`,
      `/h/app/versions/${NEW.toUpperCase()}`,
      "/h/app/versions/main",
    ])
      expect(versionOf(other), other).toBeUndefined()
  })

  it("names `current` for code that runs from a version, and a checkout as it is", () => {
    expect(stableRoot(`/h/e/app/versions/${NEW}`)).toBe("/h/e/app/current")
    expect(stableRoot("/h/dev/eido")).toBe("/h/dev/eido")
  })

  it("makes no path out of anything but a commit", () => {
    expect(versionDir(layout, NEW)).toBe(`/s/app/versions/${NEW}`)
    expect(() => versionDir(layout, "../../../etc")).toThrow("its commit")
    expect(isCommit(`${NEW}\n`)).toBe(false)
  })
})

describe("whether app/ can be trusted", () => {
  it("is nothing at all before the first update", () => {
    expect(current({})).toBeUndefined()
    expect(appProblem(layout, () => undefined, 501)).toBeUndefined()
    const unlinked = good()
    delete unlinked["/s/app/current"]
    expect(current(unlinked)).toBeUndefined()
  })

  it("reads the version `current` names", () => {
    expect(current(good())).toBe(NEW)
  })

  it.each<[string, string, PathFacts | undefined, string]>([
    ["app is a link", "/s/app", { ...dir(), kind: "link" }, "is a link"],
    ["app is a file", "/s/app", { ...dir(), kind: "file" }, "not a directory"],
    ["app is someone else's", "/s/app", dir({ uid: 0 }), "another user"],
    ["others can enter app", "/s/app", dir({ mode: 0o755 }), "open to other"],
    ["others can write app", "/s/app", dir({ mode: 0o722 }), "changed by"],
    [
      "versions is a link",
      "/s/app/versions",
      { ...dir(), kind: "link" },
      "is a link",
    ],
    [
      "the mirror is someone else's",
      "/s/app/repo.git",
      dir({ uid: 7 }),
      "another user",
    ],
    [
      "current is a directory",
      "/s/app/current",
      dir(),
      "does not point at a version",
    ],
    [
      "current points outside",
      "/s/app/current",
      { kind: "link", uid: 501, mode: 0o777, target: `/tmp/${NEW}` },
      "does not point at a version",
    ],
    [
      "current climbs out",
      "/s/app/current",
      {
        kind: "link",
        uid: 501,
        mode: 0o777,
        target: `versions/../../${NEW}`,
      },
      "does not point at a version",
    ],
    [
      "current is someone else's link",
      "/s/app/current",
      { kind: "link", uid: 0, mode: 0o777, target: `versions/${NEW}` },
      "another user",
    ],
    [
      "the version is a link",
      `/s/app/versions/${NEW}`,
      { ...dir(), kind: "link" },
      "is a link",
    ],
    [
      "others can write the version",
      `/s/app/versions/${NEW}`,
      dir({ mode: 0o777 }),
      "changed by others",
    ],
    ["the version is gone", `/s/app/versions/${NEW}`, undefined, "is missing"],
  ])("refuses when %s", (_, path, facts, message) => {
    const all: Record<string, PathFacts | undefined> = {
      ...good(),
      [path]: facts,
    }
    expect(() => currentVersion(layout, (asked) => all[asked], 501)).toThrow(
      message
    )
  })
})
