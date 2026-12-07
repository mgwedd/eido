import { describe, expect, it } from "vitest"

import { mountOptions, parseDf, volumeProblem } from "./volume.ts"

describe("parseDf", () => {
  it("reads the device and a mount point that holds spaces", () => {
    const out =
      "Filesystem   512-blocks       Used Available Capacity  Mounted on\n/dev/disk4s1  1000 200 800   20%    /Volumes/My Drive\n"
    expect(parseDf(out)).toEqual({
      device: "/dev/disk4s1",
      mountPoint: "/Volumes/My Drive",
    })
  })

  it("is undefined for output that is not a df table", () => {
    expect(parseDf("df: /nope: No such file or directory\n")).toBeUndefined()
    expect(parseDf("")).toBeUndefined()
  })
})

describe("mountOptions", () => {
  const out = [
    "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
    "/dev/disk4s1 on /Volumes/Handy (hfs, local, nodev, nosuid, noowners, mounted by u)",
    "/dev/disk4s2 on /Volumes/Handy on Two (apfs, local)",
    "",
  ].join("\n")

  it("returns the trimmed options of the line for that device and mount point", () => {
    expect(mountOptions(out, "/dev/disk4s1", "/Volumes/Handy")).toEqual([
      "hfs",
      "local",
      "nodev",
      "nosuid",
      "noowners",
      "mounted by u",
    ])
    expect(mountOptions(out, "/dev/disk4s2", "/Volumes/Handy on Two")).toEqual([
      "apfs",
      "local",
    ])
  })

  it("does not match another device or a mount point that only starts the same", () => {
    expect(mountOptions(out, "/dev/disk4s1", "/Volumes/Hand")).toBeUndefined()
    expect(mountOptions(out, "/dev/disk9", "/Volumes/Handy")).toBeUndefined()
  })
})

describe("volumeProblem", () => {
  it("accepts a local volume with exec that honours ownership", () => {
    expect(volumeProblem(["apfs", "local", "journaled"])).toBeUndefined()
  })

  it("names each reason a copy there is unsafe", () => {
    expect(volumeProblem(["smbfs", "nodev"])).toBe("is not a local volume")
    expect(volumeProblem(["hfs", "local", "noowners"])).toBe(
      "ignores ownership (noowners)"
    )
    expect(volumeProblem(["apfs", "local", "noexec"])).toBe("is mounted noexec")
  })
})
