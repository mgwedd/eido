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
import { pinHelper } from "./helper-install.ts"
import { stackHere } from "./helper-install.test-support.ts"
import {
  agentSocket,
  authorizeReport,
  defaultInstallDir,
  finish,
  installEventKitHelper,
  parseArgs,
  pinLines,
  pins,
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

  test("keeps the Helper that is pinned when the new pin cannot be saved", () => {
    const work = temp()
    const source = path.join(work, "built")
    const dir = path.join(work, "helper")
    writeFileSync(source, "abc")
    const first = installEventKitHelper(source, dir)
    writeFileSync(source, "abd")
    expect(() =>
      installEventKitHelper(source, dir, () => {
        throw new Error("no space left")
      })
    ).toThrow("no space left")
    expect(readFileSync(first.path, "utf8")).toBe("abc")
    expect(statSync(first.path).mode & 0o777).toBe(0o500)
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

  test("puts the agent's socket under the stack's run directory", () => {
    expect(agentSocket("/Users/o", {})).toBe(
      "/Users/o/Library/Application Support/eido-dev/run/eventkit-helper/helper.sock"
    )
    expect(agentSocket("/Users/o", { EIDO_STACK_DIR: "/var/stack" })).toBe(
      "/var/stack/run/eventkit-helper/helper.sock"
    )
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

describe("after the build", () => {
  const install = { path: "/opt/h/eido-helper", sha256: ABC }

  /** launchd and macOS as made up here: every command works, and macOS answers `grants`. */
  function world(
    options: { grants?: object; settings?: string; reload?: number } = {}
  ) {
    const here = stackHere({
      ...(options.settings === undefined ? {} : { settings: options.settings }),
      ...(options.reload === undefined ? {} : { codes: [options.reload] }),
    })
    const files = new Map<string, string>()
    const commands: string[] = []
    const out: string[] = []
    let now = 0
    const deps: Parameters<typeof finish>[0] = {
      uid: 501,
      home: here.deps.home,
      exec: (command, args) => {
        commands.push([command, ...args].join(" "))
        const one = args.at(-1) ?? ""
        // The one-shot job writes what the owner answered where its plist says.
        if (args[0] === "bootstrap" && one.includes("authorize")) {
          const log = /<key>StandardOutPath<\/key>\s*<string>([^<]*)/.exec(
            files.get(one) ?? ""
          )?.[1]
          files.set(
            log ?? "",
            JSON.stringify(
              options.grants ?? { calendars: true, reminders: true }
            )
          )
        }
        return Promise.resolve({
          code: args[0] === "print" ? 113 : 0,
          stdout: "",
          stderr: "",
        })
      },
      files: {
        exists: (file) => files.has(file),
        read: (file) => files.get(file),
        write: (file, text) => void files.set(file, text),
        remove: (file) => void files.delete(file),
        ensurePrivateDir: () => undefined,
      },
      now: () => now,
      sleep: (ms) => {
        now += ms
        return Promise.resolve()
      },
    }
    return {
      here,
      out,
      commands,
      run: () =>
        finish(
          deps,
          here.deps,
          install,
          pinHelper(here.deps, pins(install)),
          (line) => out.push(line)
        ),
    }
  }

  test("loads the agent, pins the helper in stack.env, has eido read it and asks macOS", async () => {
    const w = world({ settings: "EIDO_WEB_PORT=3001\n" })
    expect(await w.run()).toBe(0)
    expect(w.here.saved()).toEqual({
      EIDO_WEB_PORT: "3001",
      EIDO_EVENTKIT_HELPER: install.path,
      EIDO_EVENTKIT_HELPER_SHA256: ABC,
    })
    expect(w.here.ran).toEqual(["reload"])
    expect(w.out).toContain("Calendars: allowed\nReminders: allowed")
    expect(w.out.at(-1)).toBe(
      "Next, in eido: connect Apple Calendar and Reminders."
    )
  })

  test("prints the two lines where no stack.env takes them", async () => {
    const w = world()
    expect(await w.run()).toBe(0)
    expect(w.here.ran).toEqual([])
    expect(w.out).toContain(pinLines(install))
  })

  test("fails on a refused grant, and before asking when eido did not start again", async () => {
    const refused = world({
      settings: "# none\n",
      grants: { calendars: true, reminders: false },
    })
    expect(await refused.run()).toBe(1)
    expect(refused.out.at(-1)).toContain("Reminders: refused")
    const down = world({ settings: "# none\n", reload: 1 })
    expect(await down.run()).toBe(1)
    expect(down.commands.join()).not.toContain("authorize")
  })
})
