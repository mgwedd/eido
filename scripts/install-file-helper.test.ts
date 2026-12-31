import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import { pinHelper } from "./helper-install.ts"
import { stackHere } from "./helper-install.test-support.ts"
import {
  cargoBuild,
  finish,
  helperFileName,
  installDirOf,
  installFileHelper,
  pinLines,
  pins,
} from "./install-file-helper.ts"

const dirs: string[] = []
function temp(): string {
  const dir = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "eido-install-helper-"))
  )
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

// SHA-256 of the ASCII bytes "abc", from the FIPS 180 test vector.
const ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"

describe("install-file-helper", () => {
  test("installs the binary and returns the pin the gate configuration records", () => {
    const work = temp()
    const source = path.join(work, "built")
    writeFileSync(source, "abc")
    const install = installFileHelper(source, path.join(work, "bin"), "linux")
    expect(install.path).toBe(path.join(work, "bin", "eido-file-helper"))
    expect(install.sha256).toBe(ABC)
    expect(readFileSync(install.path, "utf8")).toBe("abc")
    expect(pinLines(install)).toBe(
      `EIDO_FILE_HELPER_PATH=${install.path}\nEIDO_FILE_HELPER_SHA256=${ABC}`
    )
  })

  test("an upgrade replaces the binary and the pin changes", () => {
    const work = temp()
    const source = path.join(work, "built")
    const dir = path.join(work, "bin")
    writeFileSync(source, "abc")
    const first = installFileHelper(source, dir, "linux")
    writeFileSync(source, "abd")
    const second = installFileHelper(source, dir, "linux")
    expect(second.path).toBe(first.path)
    expect(second.sha256).not.toBe(first.sha256)
    expect(readFileSync(second.path, "utf8")).toBe("abd")
  })

  test.each([
    ["a stack.env that cannot be read", { settings: "EIDO_WEB_PORT='3\n" }],
    ["a full disk", { settings: "# none\n", full: true }],
  ])(
    "keeps the helper that is pinned when the new pin meets %s",
    (_name, at) => {
      const work = temp()
      const source = path.join(work, "built")
      const dir = path.join(work, "bin")
      const { deps } = stackHere(at)
      const place = () =>
        installFileHelper(
          source,
          dir,
          "linux",
          (made) => void pinHelper(deps, pins(made))
        )
      writeFileSync(source, "abd")
      expect(place).toThrow()
      expect(readdirSync(dir)).toEqual([])
      writeFileSync(source, "abc")
      const first = installFileHelper(source, dir, "linux")
      writeFileSync(source, "abd")
      expect(place).toThrow()
      expect(readFileSync(first.path, "utf8")).toBe("abc")
      expect(readdirSync(dir)).toEqual(["eido-file-helper"])
    }
  )

  test("takes the binary from where it told cargo to build", () => {
    const { args, built } = cargoBuild("/r/file-helper", "darwin")
    expect(args[args.indexOf("--target-dir") + 1]).toBe("/r/file-helper/target")
    expect(built).toBe("/r/file-helper/target/release/eido-file-helper")
  })

  test.skipIf(process.platform === "win32")(
    "pins the place itself when the directory is reached through a link",
    () => {
      const work = temp()
      const source = path.join(work, "built")
      writeFileSync(source, "abc")
      const link = path.join(work, "link")
      symlinkSync(temp(), link)
      const install = installFileHelper(source, path.join(link, "bin"), "linux")
      expect(install.path).toBe(
        path.join(dirs.at(-1) ?? "", "bin", "eido-file-helper")
      )
    }
  )

  test("refuses a relative install directory", () => {
    const work = temp()
    const source = path.join(work, "built")
    writeFileSync(source, "abc")
    expect(() => installFileHelper(source, "relative/bin", "linux")).toThrow(
      "absolute"
    )
  })

  test.skipIf(process.platform === "win32")(
    "refuses a directory that group or others can write and installs nothing",
    () => {
      const work = temp()
      const source = path.join(work, "built")
      writeFileSync(source, "abc")
      const dir = path.join(work, "bin")
      installFileHelper(source, dir, "linux")
      chmodSync(dir, 0o770)
      expect(() => installFileHelper(source, dir, "linux")).toThrow(
        "writable by group or others"
      )
      chmodSync(dir, 0o700)
    }
  )

  test("goes beside the stack's data when no directory is given", () => {
    const mac = { platform: "darwin", env: {}, home: "/Users/o" } as const
    expect(installDirOf([], mac)).toBe(
      "/Users/o/Library/Application Support/eido-dev/file-helper"
    )
    expect(
      installDirOf([], { ...mac, env: { EIDO_STACK_DIR: "/Volumes/e" } })
    ).toBe("/Volumes/e/file-helper")
    expect(installDirOf(["/opt/f"], mac)).toBe("/opt/f")
    expect(() => installDirOf(["/opt/f", "/opt/g"], mac)).toThrow("usage")
  })

  test("names the Windows binary with .exe", () => {
    expect(helperFileName("win32")).toBe("eido-file-helper.exe")
    expect(helperFileName("darwin")).toBe("eido-file-helper")
  })
})

describe("after the build", () => {
  const install = { path: "/opt/f/eido-file-helper", sha256: ABC }

  test("pins the helper in stack.env and has eido read it", () => {
    const here = stackHere({ settings: "# none\n", codes: [3] })
    const out: string[] = []
    const pinned = pinHelper(here.deps, pins(install))
    expect(finish(here.deps, install, pinned, (line) => out.push(line))).toBe(3)
    expect(here.saved()).toEqual({
      EIDO_FILE_HELPER_PATH: install.path,
      EIDO_FILE_HELPER_SHA256: ABC,
    })
    expect(here.ran).toEqual(["reload"])
    expect(out).toHaveLength(1)
  })

  test.each([
    ["there is no stack", {}],
    ["the plane has the gate", { settings: "EIDO_STACK_PLANE=split\n" }],
    [
      "the plane is chosen outside the file",
      { settings: "# none\n", env: { EIDO_STACK_PLANE: "split" } },
    ],
  ])("prints the pin and changes nothing when %s", (_name, options) => {
    const here = stackHere(options)
    const before = here.saved()
    const out: string[] = []
    const pinned = pinHelper(here.deps, pins(install))
    expect(finish(here.deps, install, pinned, (line) => out.push(line))).toBe(0)
    expect(out).toEqual([pinLines(install)])
    expect(here.saved()).toEqual(before)
    expect(here.ran).toEqual([])
  })
})
