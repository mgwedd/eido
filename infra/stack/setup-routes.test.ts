import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import { validateStackError, validateStackSetup } from "@eido/schemas"

import { harness } from "../llama/test-support.ts"
import { main } from "./cli.ts"
import { formatStackSettings, parseStackSettings } from "./settings.ts"
import { createSupervisor } from "./supervisor.ts"
import { KEYCHAIN, RUN, SETTINGS, STACK, world } from "./test-support.ts"

const FILE = `${STACK}/setup.json`
const TRYING = `${RUN}/setting-trying`
const RELAY = {
  key: "EIDO_ASSISTANT_RELAY_URL",
  value: "http://127.0.0.1:23917",
}
const FILES_SYNC = { key: "EIDO_FILES_SYNC", value: "1" }

/** The updater's routes, which are not what is tested here (update/routes.test.ts). */
const NO_UPDATES = {
  handle: () => Promise.resolve(undefined),
  settled: () => Promise.resolve(),
}

function setup(options: Parameters<typeof world>[0] = {}) {
  const w = world({
    settings: { text: `EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN}\n` },
    env: {},
    stored: true,
    ...options,
  })
  const log: string[] = []
  const supervisor = createSupervisor({
    updates: NO_UPDATES,
    stack: w.deps,
    llama: harness().deps,
    uid: 501,
    pid: 4242,
    writeSettings: w.deps.files.replace,
    log: (line) => log.push(line),
  })
  const ask = async (method: string, path: string, body?: unknown) => {
    const reply = await supervisor.handle(
      method,
      path,
      body === undefined ? "" : JSON.stringify(body)
    )
    return reply
  }
  const post = (path: string, body: unknown) =>
    ask("POST", `/setup/${path}`, body)
  const start = async () => {
    expect(await main(["prod", "--background"], w.deps)).toBe(0)
  }
  const pids = () =>
    Object.fromEntries(
      w.procs.filter((p) => p.alive).map((p) => [p.spec.name, p.pid])
    )
  const envOf = (name: string) =>
    w.procs.find((p) => p.alive && p.spec.name === name)?.spec.env ?? {}
  return { w, log, supervisor, ask, post, start, pids, envOf }
}

const settingsOf = (t: ReturnType<typeof setup>) =>
  parseStackSettings(t.w.files.get(SETTINGS) ?? "")

function bodyOf(reply: { body: unknown }) {
  const checked = validateStackSetup(reply.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

function errorOf(reply: { status: number; body: unknown }) {
  const checked = validateStackError(reply.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return [reply.status, checked.value.error, checked.value.message]
}

describe("GET /setup", () => {
  it("says what the Mac knows, in the shape the gate reads, and writes down the steps that are done", async () => {
    const t = setup()
    await t.start()
    const reply = await t.ask("GET", "/setup")
    expect(reply.status).toBe(200)
    const { install, facts, records } = bodyOf(reply)
    expect(install).toEqual({ platform: "darwin", plane: "single" })
    expect(facts).toContainEqual({ check: "vault.keychain", code: "ready" })
    expect(facts).toContainEqual({ check: "mac.processes", code: "running" })
    expect(records.map(({ step, state }) => [step, state])).toContainEqual([
      "vault/create",
      "done",
    ])
    expect(t.w.stats.get(FILE)?.mode).toBe(0o100600)
  })

  it("looks at the Mac once for several looks at the app, and anew after five seconds", async () => {
    const t = setup()
    await t.ask("GET", "/setup")
    const calls = t.w.tailscaleCalls.length
    await t.ask("GET", "/setup")
    expect(t.w.tailscaleCalls).toHaveLength(calls)
    await t.w.deps.clock.sleep(5_000)
    await t.ask("GET", "/setup")
    expect(t.w.tailscaleCalls.length).toBeGreaterThan(calls)
  })

  it("answers when stack.env cannot be read, and says so", async () => {
    const t = setup({ settings: { text: "", mode: 0o100644 } })
    const { facts } = bodyOf(await t.ask("GET", "/setup"))
    expect(facts).toContainEqual({
      check: "mac.settings",
      code: "open-to-others",
    })
  })
})

describe("POST /setup/records", () => {
  it("keeps what the person did, in place of what was there", async () => {
    const t = setup()
    const at = (state: string) =>
      t.post("records", { step: "claude/relay", version: 1, state })
    expect(bodyOf(await at("skipped")).records).toContainEqual(
      expect.objectContaining({ step: "claude/relay", state: "skipped" })
    )
    const { records } = bodyOf(await at("done"))
    expect(records.filter(({ step }) => step === "claude/relay")).toEqual([
      {
        step: "claude/relay",
        version: 1,
        state: "done",
        at: expect.any(String) as string,
      },
    ])
  })

  it("refuses a step or a version eido does not have", async () => {
    const t = setup()
    const step = (step: string, version: number) =>
      t.post("records", { step, version, state: "done" }).then(errorOf)
    expect(await step("claude/nothing", 1)).toEqual([
      400,
      "invalid_body",
      "there is no setup step claude/nothing",
    ])
    expect((await step("claude/relay", 99))[0]).toBe(409)
    expect(errorOf(await t.post("records", { step: 1 }))[1]).toBe(
      "invalid_body"
    )
    expect(t.w.files.has(FILE)).toBe(false)
  })
})

describe("POST /setup/settings", () => {
  it("writes the setting, answers, then starts again only what reads it", async () => {
    const t = setup()
    await t.start()
    const before = t.pids()
    const reply = await t.post("settings", { set: [RELAY] })
    expect(reply.status).toBe(202)
    bodyOf(reply)
    // The gate that carries the answer is still the old one.
    expect(t.pids()).toEqual(before)
    expect(t.w.files.get(SETTINGS)).toContain(`${RELAY.key}=${RELAY.value}`)
    await t.supervisor.settled()
    const after = t.pids()
    expect(after["web"]).toBe(before["web"])
    expect(after["gate"]).not.toBe(before["gate"])
    expect(after["core"]).not.toBe(before["core"])
    expect(t.envOf("gate")[RELAY.key]).toBe(RELAY.value)
    expect(t.w.builds()).toBe(1)
  })

  it("starts core alone for a setting only core reads", async () => {
    const t = setup()
    await t.start()
    const before = t.pids()
    await t.post("settings", { set: [FILES_SYNC] })
    await t.supervisor.settled()
    const after = t.pids()
    expect([after["gate"], after["web"]]).toEqual([
      before["gate"],
      before["web"],
    ])
    expect(after["core"]).not.toBe(before["core"])
  })

  it("starts nothing for a setting nothing that runs reads, or while eido is stopped", async () => {
    const t = setup()
    expect((await t.post("settings", { set: [RELAY] })).status).toBe(202)
    await t.supervisor.settled()
    expect(t.w.procs).toEqual([])
    await t.start()
    const before = t.pids()
    await t.post("settings", {
      set: [{ key: "EIDO_UPDATE_CHECK", value: "1" }],
    })
    await t.supervisor.settled()
    expect(t.pids()).toEqual(before)
  })

  it("empties a setting the setup has no fixed value for", async () => {
    const t = setup()
    const set = (value: string) =>
      t.post("settings", { set: [{ key: "EIDO_PROTON_USERNAME", value }] })
    await set("owner@example.com")
    expect(t.w.files.get(SETTINGS)).toContain("owner@example.com")
    await set("")
    expect(t.w.files.get(SETTINGS)).not.toContain("EIDO_PROTON_USERNAME")
  })

  it.each([
    [{ key: "EIDO_TAILNET_HOST", value: "evil.example.com" }, /not a setting/],
    [{ ...RELAY, value: "http://127.0.0.1:1" }, /does not take that value/],
    [{ key: "EIDO_BRIDGE_IMAP_PORT", value: "x" }, /EIDO_BRIDGE_IMAP_PORT/],
  ])("refuses %j and writes nothing", async (setting, message) => {
    const t = setup()
    const text = t.w.files.get(SETTINGS)
    const [status, , why] = errorOf(
      await t.post("settings", { set: [setting] })
    )
    expect(status).toBe(400)
    expect(why).toMatch(message)
    expect(t.w.files.get(SETTINGS)).toBe(text)
  })

  it("puts the old settings back and starts again when eido does not start with the new ones", async () => {
    const t = setup()
    await t.start()
    const settings = settingsOf(t)
    const { launch } = t.w.deps
    t.w.deps.launch = (spec, launchOptions) => {
      const launched = launch(spec, launchOptions)
      if (spec.name === "gate" && spec.env[RELAY.key] !== undefined)
        t.w.procs.at(-1)?.exit(1)
      return launched
    }
    await t.post("settings", { set: [RELAY] })
    await t.supervisor.settled()
    expect(settingsOf(t)).toEqual(settings)
    expect(t.w.files.has(TRYING)).toBe(false)
    expect(Object.keys(t.pids()).sort()).toEqual(["core", "gate", "web"])
    expect(t.envOf("gate")).not.toHaveProperty(RELAY.key)
    t.w.modified.set(`${RUN}/setting-put-back`, t.w.deps.clock.now())
    await t.w.deps.clock.sleep(5_000)
    expect(bodyOf(await t.ask("GET", "/setup")).facts).toContainEqual({
      check: "mac.settings",
      code: "put-back",
    })
    // The next one that works ends the note.
    t.w.deps.launch = launch
    await t.post("settings", { set: [FILES_SYNC] })
    await t.supervisor.settled()
    expect(t.w.files.has(`${RUN}/setting-put-back`)).toBe(false)
  })

  /** From now on the gate does not start with the relay's setting. */
  const refuseRelay = (t: ReturnType<typeof setup>, meanwhile = () => {}) => {
    const { launch } = t.w.deps
    t.w.deps.launch = (spec, options) => {
      const launched = launch(spec, options)
      if (spec.name === "gate" && spec.env[RELAY.key] !== undefined) {
        meanwhile()
        t.w.procs.at(-1)?.exit(1)
      }
      return launched
    }
  }

  it("puts back only what it set: another setting saved meanwhile stays", async () => {
    const t = setup()
    await t.start()
    let other: Promise<{ status: number }> | undefined
    refuseRelay(t, () => {
      other = t.ask("POST", "/settings", {
        expectedSha256: createHash("sha256")
          .update(t.w.files.get(SETTINGS) ?? "")
          .digest("hex"),
        set: { EIDO_FILES_SYNC: "1" },
      })
    })
    await t.post("settings", { set: [RELAY] })
    await t.supervisor.settled()
    expect((await other)?.status).toBe(200)
    expect(settingsOf(t)).toEqual({
      EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN,
      EIDO_FILES_SYNC: "1",
    })
    // What runs has it too.
    expect(t.envOf("core")).toHaveProperty("EIDO_FILES_SYNC", "1")
  })

  it("starts what ran before when the settings are damaged while it tries, and tries nothing again later", async () => {
    const t = setup()
    await t.start()
    refuseRelay(t, () => {
      const text = t.w.files.get(SETTINGS) ?? ""
      t.w.deps.files.replace(SETTINGS, `${text}EIDO_WEB_PORT='3\n`)
    })
    await t.post("settings", { set: [RELAY] })
    await t.supervisor.settled()
    expect(Object.keys(t.pids()).sort()).toEqual(["core", "gate", "web"])
    expect(t.envOf("gate")).not.toHaveProperty(RELAY.key)
    expect(t.log.join("\n")).toContain("EIDO_WEB_PORT: line")
    // The owner takes the damaged line out.
    const text = t.w.files.get(SETTINGS) ?? ""
    t.w.deps.files.replace(SETTINGS, text.replace("EIDO_WEB_PORT='3\n", ""))
    await t.supervisor.tend()
    expect(settingsOf(t)).toEqual({ EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN })
  })

  it.each(["boot", "heal"])(
    "%s takes a setting back that was still being tried when the Mac lost power",
    async (command) => {
      const t = setup()
      await t.start()
      refuseRelay(t)
      const { sleep } = t.w.deps.clock
      t.w.deps.clock.sleep = () => new Promise(() => undefined)
      await t.post("settings", { set: [RELAY] })
      t.w.deps.clock.sleep = sleep
      for (const { exit } of t.w.procs) exit(1)
      expect(settingsOf(t)).toHaveProperty(RELAY.key)
      expect(await main([command], t.w.deps)).toBe(0)
      expect(settingsOf(t)).toEqual({ EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN })
      expect(Object.keys(t.pids()).sort()).toEqual(["core", "gate", "web"])
      expect(t.w.files.has(TRYING)).toBe(false)
      expect(t.w.files.get(`${RUN}/setting-put-back`)).toContain(RELAY.key)
    }
  )

  it("changes nothing while its settings cannot be read", async () => {
    const text = "EIDO_ASSISTANT_SURFACES='status\n"
    const t = setup({ settings: { text } })
    const reply = await t.post("settings", { set: [FILES_SYNC] })
    expect(errorOf(reply)[1]).toBe("unavailable")
    expect(t.w.files.get(SETTINGS)).toBe(text)
  })

  it("starts nothing for somebody who stopped eido right after saving", async () => {
    const t = setup()
    await t.start()
    await t.post("settings", { set: [RELAY] })
    await main(["stop"], t.w.deps)
    await t.supervisor.settled()
    expect(t.pids()).toEqual({})
    expect(t.w.files.has(`${RUN}/heal.json`)).toBe(false)
    // Saved all the same, for the next start.
    expect(t.w.files.get(SETTINGS)).toContain(RELAY.key)
  })

  it.each([
    ["while the parts start again", false],
    ["while a start that failed is put back", true],
  ])("starts nothing more for somebody who stops eido %s", async (_, fails) => {
    const t = setup()
    await t.start()
    const { launch } = t.w.deps
    let stopped: Promise<number> | undefined
    t.w.deps.launch = (spec, launchOptions) => {
      const launched = launch(spec, launchOptions)
      const isNew = spec.env[RELAY.key] !== undefined
      if (spec.name === "gate" && isNew && fails) t.w.procs.at(-1)?.exit(1)
      if (spec.name === "gate" && isNew !== fails)
        stopped ??= main(["stop"], t.w.deps)
      return launched
    }
    await t.post("settings", { set: [RELAY] })
    await t.supervisor.settled()
    expect(await stopped).toBe(0)
    expect(t.pids()).toEqual({})
    expect(t.w.files.has(`${RUN}/heal.json`)).toBe(false)
  })

  it("leaves a start owed when the old settings do not start either", async () => {
    const t = setup()
    await t.start()
    const { launch } = t.w.deps
    t.w.deps.launch = (spec, launchOptions) => {
      const launched = launch(spec, launchOptions)
      t.w.procs.at(-1)?.exit(1)
      return launched
    }
    await t.post("settings", { set: [RELAY] })
    await t.supervisor.settled()
    expect(JSON.parse(t.w.files.get(`${RUN}/heal.json`) ?? "{}")).toMatchObject(
      { pending: true }
    )
  })

  it("writes nothing while Tailscale cannot say eido's address, which a new gate needs", async () => {
    const options: Parameters<typeof world>[0] = {
      settings: { text: `EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN}\n` },
      env: {},
    }
    const w = world(options)
    const supervisor = createSupervisor({
      updates: NO_UPDATES,
      stack: w.deps,
      llama: harness().deps,
      uid: 501,
      pid: 4242,
      writeSettings: w.deps.files.replace,
      log: () => undefined,
    })
    await main(["prod", "--background"], w.deps)
    options.tailscaleDown = true
    const reply = await supervisor.handle(
      "POST",
      "/setup/settings",
      JSON.stringify({ set: [RELAY] })
    )
    expect(errorOf(reply)[1]).toBe("unavailable")
    expect(w.files.get(SETTINGS)).not.toContain(RELAY.key)
  })

  it("writes nothing while an update runs, which starts the same parts", async () => {
    const options: Parameters<typeof world>[0] = {
      settings: { text: `EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN}\n` },
      env: {},
    }
    const t = setup(options)
    await t.start()
    t.w.deps.updating = () => true
    expect(errorOf(await t.post("settings", { set: [RELAY] }))[1]).toBe("busy")
    expect(errorOf(await t.post("repairs", { repair: "start-core" }))[1]).toBe(
      "busy"
    )
    expect(t.w.files.get(SETTINGS)).not.toContain(RELAY.key)
  })

  it("takes a setting back at the next start when an update took over before it was proved", async () => {
    const t = setup()
    await t.start()
    let turn: "go" | "wait" = "go"
    t.w.deps.updateTurn = () => turn
    const { launch } = t.w.deps
    t.w.deps.launch = (spec, launchOptions) => {
      if (t.w.files.has(TRYING)) turn = "wait"
      return launch(spec, launchOptions)
    }
    await t.post("settings", { set: [RELAY] })
    await t.supervisor.settled()
    expect(t.w.files.get(SETTINGS)).toContain(RELAY.key)
    // Core was not started any more, and the update stops what still runs.
    expect(Object.keys(t.pids())).toEqual(["web"])
    turn = "go"
    await main(["stop"], t.w.deps)
    expect(await main(["boot"], t.w.deps)).toBe(0)
    expect(t.w.files.get(SETTINGS)).not.toContain(RELAY.key)
    expect(t.w.files.has(TRYING)).toBe(false)
    expect(t.envOf("gate")[RELAY.key]).toBeUndefined()
  })

  it("lets one change through at a time", async () => {
    const t = setup()
    await t.start()
    const [first, second] = await Promise.all([
      t.post("settings", { set: [RELAY] }),
      t.post("settings", { set: [FILES_SYNC] }),
    ])
    expect([first.status, second.status].sort()).toEqual([202, 409])
    await t.supervisor.settled()
    expect(t.w.files.get(SETTINGS)?.match(/^EIDO_/gm)).toHaveLength(2)
  })
})

describe("POST /setup/repairs", () => {
  const repairOf = (name: string) => ({ repair: name })

  describe("while the settings are damaged", () => {
    const LIMITS = {
      EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN,
      EIDO_ASSISTANT_RELAY_URL: RELAY.value,
      EIDO_ASSISTANT_SURFACES: "status",
    }
    const damaged = async () => {
      const text = formatStackSettings(LIMITS)
      const t = setup({ settings: { text } })
      await t.start()
      t.w.files.set(SETTINGS, text.replace("=status", "='status"))
      return t
    }

    it.each([
      "start-again",
      "start-core",
      "restart-core",
      "start-model",
      "apply-routes",
      "start-relay-agent",
    ])("%s starts nothing", async (name) => {
      const t = await damaged()
      t.w.procs.find((p) => p.spec.name === "web")?.exit(1)
      const before = t.pids()
      const [status, code, why] = errorOf(
        await t.post("repairs", repairOf(name))
      )
      expect([status, code]).toEqual([409, "unavailable"])
      expect(why).toContain("EIDO_ASSISTANT_SURFACES")
      await t.supervisor.settled()
      expect(t.pids()).toEqual(before)
    })

    it("the app says which and what to do, and takes no guess at it", async () => {
      const t = await damaged()
      const said = async () => {
        await t.w.deps.clock.sleep(5_000)
        const { facts } = bodyOf(await t.ask("GET", "/setup"))
        return facts.find(({ check }) => check === "mac.settings")
      }
      const damage = {
        check: "mac.settings",
        code: "damaged",
        detail: "EIDO_ASSISTANT_SURFACES",
      }
      expect(await said()).toEqual(damage)
      expect((await t.ask("GET", "/jobs")).status).toBe(200)
      const before = t.w.files.get(SETTINGS)
      await t.post("repairs", repairOf("mend-settings"))
      await t.supervisor.settled()
      expect(t.w.files.get(SETTINGS)).toBe(before)
      expect(await said()).toEqual(damage)
      expect(bodyOf(await t.ask("GET", "/setup")).repaired).toEqual([])
    })

    it("core can be stopped, and not started again", async () => {
      const t = await damaged()
      const core = (kind: string) =>
        t.ask("POST", `/jobs/${kind}`, { names: ["core"] })
      expect((await core("restart")).status).toBe(500)
      expect((await core("stop")).status).toBe(202)
      await t.supervisor.settled()
      expect(t.pids()).not.toHaveProperty("core")
      expect((await core("start")).status).toBe(500)
      await t.supervisor.settled()
      expect(t.pids()).not.toHaveProperty("core")
    })

    it("still removes old versions by itself", async () => {
      const t = setup({
        settings: { text: "EIDO_WEB_PORT='3\n" },
        oldVersions: true,
      })
      await t.supervisor.tend()
      expect(t.log).toContain("supervisor | repaired: clean-old-versions")
    })
  })

  it("makes settings that others can read the owner's alone", async () => {
    const t = setup()
    await t.start()
    t.w.deps.files.setMode(SETTINGS, 0o644)
    await t.post("repairs", repairOf("mend-settings"))
    await t.supervisor.settled()
    expect(t.w.stats.get(SETTINGS)?.mode).toBe(0o100600)
  })

  it("starts core again after the reply, and remembers it", async () => {
    const t = setup()
    await t.start()
    await t.ask("POST", "/jobs/stop", { names: ["core"] })
    await t.supervisor.settled()
    const reply = await t.post("repairs", repairOf("start-core"))
    expect(reply.status).toBe(202)
    expect(t.pids()["core"]).toBeUndefined()
    await t.supervisor.settled()
    expect(t.pids()["core"]).toBeDefined()
    expect(bodyOf(await t.ask("GET", "/setup")).repaired).toEqual([
      { repair: "start-core", at: expect.any(String) as string },
    ])
  })

  it("restarts a core that runs, which starting it does not", async () => {
    const t = setup()
    await t.start()
    const before = t.pids()
    await t.post("repairs", repairOf("restart-core"))
    await t.supervisor.settled()
    const after = t.pids()
    expect(after["core"]).toBeDefined()
    expect(after["core"]).not.toBe(before["core"])
    expect(after["gate"]).toBe(before["gate"])
    expect(bodyOf(await t.ask("GET", "/setup")).repaired).toMatchObject([
      { repair: "restart-core" },
    ])
  })

  it("owes a core that ran and did not come back, and tries again by itself", async () => {
    const options: Parameters<typeof world>[0] = {}
    const t = setup(options)
    await t.start()
    const { launch } = t.w.deps
    t.w.deps.launch = (spec, launchOptions) => {
      const launched = launch(spec, launchOptions)
      t.w.procs.at(-1)?.exit(1)
      return launched
    }
    await t.post("repairs", repairOf("restart-core"))
    await t.supervisor.settled()
    expect(t.pids()["core"]).toBeUndefined()
    t.w.deps.launch = launch
    await t.w.deps.clock.sleep(10 * 60_000)
    await t.supervisor.tend()
    expect(t.pids()["core"]).toBeDefined()
  })

  it("logs a repair that did not work and one that had nothing to do, and remembers neither", async () => {
    const t = setup()
    await t.start()
    await t.post("repairs", repairOf("start-relay-agent"))
    await t.supervisor.settled()
    await t.post("repairs", repairOf("start-core"))
    await t.supervisor.settled()
    expect(t.log).toContain("setup | start-core: nothing to do")
    expect(t.log.join("\n")).toMatch(/start-relay-agent failed: no relay/)
    expect(bodyOf(await t.ask("GET", "/setup")).repaired).toEqual([])
  })

  it("refuses while eido is stopped, while a part starts, and for a name it does not have", async () => {
    const t = setup()
    expect(errorOf(await t.post("repairs", repairOf("start-core")))[1]).toBe(
      "stack_not_running"
    )
    await t.start()
    const [first, second] = await Promise.all([
      t.post("repairs", repairOf("start-core")),
      t.post("repairs", repairOf("start-core")),
    ])
    expect([first.status, second.status].sort()).toEqual([202, 409])
    expect(errorOf(await t.post("repairs", repairOf("format-disk")))[0]).toBe(
      400
    )
    await t.supervisor.settled()
  })
})

describe("the minute's round", () => {
  it("leaves routes that are gone to the person, whose press puts them back", async () => {
    const t = setup()
    await t.start()
    delete t.w.serve.Web
    delete t.w.serve.TCP
    await t.supervisor.tend()
    expect(t.w.serve.Web).toBeUndefined()
    await t.post("repairs", { repair: "apply-routes" })
    await t.supervisor.settled()
    expect(Object.keys(t.w.serve.Web ?? {})).toHaveLength(1)
    await t.w.deps.clock.sleep(5_000)
    expect(bodyOf(await t.ask("GET", "/setup")).repaired).toEqual([
      { repair: "apply-routes", at: expect.any(String) as string },
    ])
  })

  it("removes old versions of eido, and says so", async () => {
    const t = setup({ oldVersions: true })
    await t.start()
    await t.supervisor.tend()
    expect(bodyOf(await t.ask("GET", "/setup")).repaired).toMatchObject([
      { repair: "clean-old-versions" },
    ])
  })

  it("leaves a route that leads elsewhere to the person, whose press corrects it", async () => {
    const t = setup()
    await t.start()
    const handlers = Object.values(t.w.serve.Web ?? {})[0]?.Handlers ?? {}
    const elsewhere = { Proxy: "http://127.0.0.1:9999" }
    handlers["/"] = elsewhere
    await t.supervisor.tend()
    expect(handlers["/"]).toBe(elsewhere)
    await t.post("repairs", { repair: "apply-routes" })
    await t.supervisor.settled()
    expect(handlers["/"]).toEqual({ Proxy: "http://127.0.0.1:3000" })
  })

  it("never touches another program's route, not even when pressed", async () => {
    const t = setup()
    await t.start()
    const handlers = Object.values(t.w.serve.Web ?? {})[0]?.Handlers ?? {}
    handlers["/other"] = { Proxy: "http://127.0.0.1:9999" }
    delete handlers["/"]
    await t.supervisor.tend()
    await t.post("repairs", { repair: "apply-routes" })
    await t.supervisor.settled()
    expect(Object.keys(handlers).sort()).toEqual([
      "/api/core",
      "/api/gate",
      "/other",
    ])
    expect(t.log.join("\n")).toMatch(/apply-routes failed: .*\/other/)
  })

  it("starts nothing for an eido that was stopped, and still removes its old versions", async () => {
    const t = setup({ oldVersions: true })
    await t.start()
    await main(["stop"], t.w.deps)
    delete t.w.serve.Web
    await t.supervisor.tend()
    expect(t.w.serve.Web).toBeUndefined()
    expect(t.pids()).toEqual({})
    expect(t.log).toContain("supervisor | repaired: clean-old-versions")
  })

  it("starts what crashed, and a press waits for the round to end", async () => {
    const t = setup()
    await t.start()
    t.w.procs.find((p) => p.alive && p.spec.name === "core")?.exit(1)
    const round = t.supervisor.tend()
    expect(t.supervisor.tend()).toBe(round)
    await round
    expect(t.pids()["core"]).toBeDefined()
    expect(bodyOf(await t.ask("GET", "/setup")).repaired).toMatchObject([
      { repair: "start-again" },
    ])
  })
})
