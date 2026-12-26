import { describe, expect, it } from "vitest"

import { CREATE_SCRIPT, STORE_SCRIPT } from "./keychain-unlock.ts"
import type { RunResult } from "./ports.ts"
import {
  parseStackSettings,
  type FileStat,
  type StackSettings,
} from "./settings.ts"
import { runSetup, type SetupDeps } from "./setup.ts"

const KEYCHAIN = "/home/u/Library/Keychains/eido/eido.keychain-db"
const PATH = "/home/u/Library/Application Support/eido-dev/stack.env"

type Interactive = {
  command: string
  args: readonly string[]
  options: unknown
}

function fake(
  options: {
    platform?: SetupDeps["platform"]
    home?: string
    env?: SetupDeps["env"]
    keychain?: "missing" | "there"
    /** The mode of the keychain that is there. */
    mode?: number
    /** A passphrase is stored for it. */
    stored?: boolean
    interactiveCode?: number
  } = {}
) {
  const texts = new Map<string, string>()
  const stats = new Map<string, FileStat>()
  const modes: [string, number][] = []
  const dirs: string[] = []
  const interactive: Interactive[] = []
  const out: string[] = []
  const err: string[] = []
  if (options.keychain !== "missing")
    stats.set(KEYCHAIN, {
      isFile: true,
      mode: options.mode ?? 0o100600,
      size: 1,
    })
  const deps: SetupDeps = {
    platform: options.platform ?? "darwin",
    env: options.env ?? {},
    home: options.home ?? "/home/u",
    exec: (command, args): Promise<RunResult> => {
      const asked = [command, ...args].join(" ")
      const stored =
        options.stored !== false &&
        asked.startsWith("security find-generic-password ")
      return Promise.resolve({ code: stored ? 0 : 44, stdout: "", stderr: "" })
    },
    interactive: (command, args, runOptions) => {
      interactive.push({ command, args, options: runOptions })
      return Promise.resolve(options.interactiveCode ?? 0)
    },
    files: {
      read: (path) => texts.get(path),
      stat: (path) => stats.get(path),
      replace: (path, text) => {
        texts.set(path, text)
        stats.set(path, { isFile: true, mode: 0o100600, size: text.length })
      },
      ensurePrivateDir: (path) => dirs.push(path),
      setMode: (path, mode) => {
        modes.push([path, mode])
        stats.set(path, { isFile: true, mode: 0o100000 | mode, size: 1 })
      },
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  }
  const written = (path = PATH): StackSettings =>
    parseStackSettings(texts.get(path) ?? "")
  return {
    deps,
    interactive,
    modes,
    dirs,
    out,
    err,
    texts,
    written,
  }
}

/** The keychain's own folder, as realpath would say it. */
const directoryOf = (path: string) => path.slice(0, path.lastIndexOf("/"))
const scriptOf = ({ args }: Interactive) => args[2]

describe("runSetup", () => {
  it("creates the keychain at its own place, asking for the password in the terminal alone", async () => {
    const f = fake({ keychain: "missing" })
    expect(await runSetup(f.deps, PATH, {})).toBe(0)
    expect(f.dirs[0]).toBe("/home/u/Library/Keychains/eido")
    expect(f.interactive).toHaveLength(1)
    expect(f.interactive.map(scriptOf)).toEqual([CREATE_SCRIPT])
    expect(f.interactive[0]?.args).toContain(KEYCHAIN)
    expect(f.written()).toEqual({ EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN })
    expect(f.out[0]).toMatch(/Choose a new password/)
  })

  it("asks nothing when eido opens its keychain by itself already", async () => {
    const f = fake()
    expect(await runSetup(f.deps, PATH, {})).toBe(0)
    expect(f.interactive).toEqual([])
    expect(f.modes).toEqual([])
  })

  it("makes an older keychain private and stores its password, once", async () => {
    const f = fake({ mode: 0o100644, stored: false })
    expect(await runSetup(f.deps, PATH, {}, directoryOf)).toBe(0)
    expect(f.modes).toEqual([[KEYCHAIN, 0o600]])
    expect(f.interactive.map(scriptOf)).toEqual([STORE_SCRIPT])
  })

  it.each([
    ["the keychain is not made", { keychain: "missing" as const }],
    ["its password is not stored", { stored: false }],
  ])(
    "writes nothing when %s, and says it can go on",
    async (_name, options) => {
      const f = fake({ ...options, interactiveCode: 1 })
      expect(await runSetup(f.deps, PATH, {}, directoryOf)).toBe(1)
      expect(f.err).toEqual(["Run this again to go on from here."])
      expect(f.texts.size).toBe(0)
    }
  )

  it("does not create a keychain at a custom path it was not asked to make", async () => {
    const f = fake({
      keychain: "missing",
      env: { EIDO_GATE_KEYCHAIN_PATH: "/elsewhere/k.keychain-db" },
    })
    expect(await runSetup(f.deps, PATH, {})).toBe(1)
    expect(f.interactive).toEqual([])
    expect(f.err[0]).toContain("/elsewhere/k.keychain-db")
  })

  it("keeps the file's keys, and does not write down what the environment sets", async () => {
    const f = fake({ env: { EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN } })
    await runSetup(f.deps, PATH, {
      EIDO_GMAIL_CLIENT_ID: "send.example.invalid",
      EIDO_WEB_PORT: "3001",
    })
    expect(f.written()).toEqual({
      EIDO_GMAIL_CLIENT_ID: "send.example.invalid",
      EIDO_WEB_PORT: "3001",
    })
  })

  it("in split mode writes the settings alone", async () => {
    const f = fake({
      keychain: "missing",
      env: { EIDO_STACK_PLANE: "split" },
    })
    expect(await runSetup(f.deps, PATH, { EIDO_STACK_PLANE: "split" })).toBe(0)
    expect(f.interactive).toEqual([])
    expect(f.written()).toEqual({ EIDO_STACK_PLANE: "split" })
  })
})

describe("runSetup off macOS", () => {
  const WIN_HOME = "C:\\Users\\s"
  const WIN_LOCAL = "C:\\Users\\s\\AppData\\Local"
  const WIN_PATH = `${WIN_LOCAL}\\eido-dev\\stack.env`
  const WIN_VAULT = `${WIN_LOCAL}\\eido-dev\\gate\\vault.json`

  it("sets the development file vault on Windows and never runs security", async () => {
    const f = fake({
      platform: "win32",
      home: WIN_HOME,
      env: { LOCALAPPDATA: WIN_LOCAL },
    })
    expect(await runSetup(f.deps, WIN_PATH, {})).toBe(0)
    expect(f.interactive).toEqual([])
    expect(f.written(WIN_PATH)).toEqual({
      EIDO_DEV_VAULT: "1",
      EIDO_GATE_VAULT_FILE: WIN_VAULT,
    })
    expect(f.dirs).toEqual([
      `${WIN_LOCAL}\\eido-dev\\gate`,
      `${WIN_LOCAL}\\eido-dev`,
    ])
    expect(f.out).toContain(
      `vault: development file vault at ${WIN_VAULT}; there is no production vault off macOS (ADR 0013)`
    )
  })

  it("keeps a vault file the environment already names", async () => {
    const f = fake({
      platform: "win32",
      home: WIN_HOME,
      env: {
        LOCALAPPDATA: WIN_LOCAL,
        EIDO_DEV_VAULT: "1",
        EIDO_GATE_VAULT_FILE: "D:\\vault.json",
      },
    })
    await runSetup(f.deps, WIN_PATH, {})
    expect(f.written(WIN_PATH)).toEqual({})
    expect(f.dirs).toEqual([`${WIN_LOCAL}\\eido-dev`])
  })

  it("uses the XDG data dir on Linux", async () => {
    const path = "/home/u/.local/share/eido-dev/stack.env"
    const f = fake({ platform: "linux" })
    await runSetup(f.deps, path, {})
    expect(f.written(path)).toEqual({
      EIDO_DEV_VAULT: "1",
      EIDO_GATE_VAULT_FILE: "/home/u/.local/share/eido-dev/gate/vault.json",
    })
  })
})
