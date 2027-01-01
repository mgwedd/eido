import { describe, expect, it } from "vitest"

import type { Repair } from "@eido/schemas"

import type { RunResult } from "./ports.ts"
import {
  repair,
  RepairRefused,
  repairsByItself,
  RETRY_MS,
  startModel,
  type Repairs,
} from "./repairs.ts"
import { readSetupFile } from "./setup-file.ts"
import { ok, world } from "./test-support.ts"

function setup(
  outcome: Partial<Record<Repair, () => boolean>> = {},
  state: { updating?: boolean; stopped?: boolean; unreadable?: Error } = {}
) {
  const w = world()
  const ran: Repair[] = []
  const run = (name: Repair) => () => {
    ran.push(name)
    return Promise.resolve().then(() => outcome[name]?.() ?? false)
  }
  const repairs: Repairs = {
    updating: () => state.updating === true,
    stopped: () => state.stopped === true,
    unreadable: () => state.unreadable,
    run: {
      "start-again": run("start-again"),
      "start-core": run("start-core"),
      "restart-core": run("restart-core"),
      "start-model": run("start-model"),
      "apply-routes": run("apply-routes"),
      "start-relay-agent": run("start-relay-agent"),
      "clean-old-versions": run("clean-old-versions"),
      "mend-settings": run("mend-settings"),
    },
    file: { ...w.deps, now: w.deps.clock.now, log: () => undefined },
  }
  return {
    w,
    ran,
    state,
    repairs,
    remembered: () =>
      readSetupFile(repairs.file).repaired.map(({ repair }) => repair),
  }
}

describe("repair", () => {
  it("remembers a repair that changed something, and no other", async () => {
    const t = setup({ "start-core": () => true })
    expect(await repair(t.repairs, "start-core")).toBe(true)
    expect(await repair(t.repairs, "start-model")).toBe(false)
    expect(t.remembered()).toEqual(["start-core"])
  })

  it.each([
    ["an update runs", { updating: true }, "busy"],
    ["the owner stopped eido", { stopped: true }, "stack_not_running"],
    [
      "eido's settings cannot be read",
      { unreadable: new Error("line 3") },
      "unavailable",
    ],
  ])("starts nothing while %s", async (_name, state, code) => {
    const t = setup({}, state)
    await expect(repair(t.repairs, "start-core")).rejects.toMatchObject({
      code,
    })
    expect(t.ran).toEqual([])
  })
})

it("mends the settings also while they stop everything else, an update that was cut off too", async () => {
  const t = setup(
    { "mend-settings": () => true },
    { updating: true, stopped: true, unreadable: new Error("line 3") }
  )
  expect(await repair(t.repairs, "mend-settings")).toBe(true)
  expect(t.ran).toEqual(["mend-settings"])
})

describe("repairsByItself", () => {
  it("does only what opens nothing and stops nothing, each minute", async () => {
    const t = setup({ "clean-old-versions": () => true })
    const log: string[] = []
    const round = repairsByItself(
      () => t.repairs,
      (line) => log.push(line)
    )
    await round()
    expect(t.ran).toEqual(["clean-old-versions"])
    expect(log).toEqual(["repaired: clean-old-versions"])
    expect(t.remembered()).toEqual(["clean-old-versions"])
  })

  it("leaves a repair that failed alone for a quarter of an hour", async () => {
    let broken = true
    const t = setup({
      "clean-old-versions": () => {
        if (broken) throw new Error("the disk is read-only")
        return true
      },
    })
    const log: string[] = []
    const round = repairsByItself(
      () => t.repairs,
      (line) => log.push(line)
    )
    const tries = () => t.ran.length
    await round()
    expect(log).toEqual([
      "repair clean-old-versions failed: the disk is read-only",
    ])
    await t.w.deps.clock.sleep(RETRY_MS - 1)
    await round()
    expect(tries()).toBe(1)
    await t.w.deps.clock.sleep(1)
    broken = false
    await round()
    await round()
    expect(tries()).toBe(3)
  })

  it("does nothing at all while an update runs", async () => {
    const t = setup({}, { updating: true })
    await repairsByItself(
      () => t.repairs,
      () => undefined
    )()
    expect(t.ran).toEqual([])
  })

  it("removes what an update left also while eido is stopped", async () => {
    const t = setup({ "clean-old-versions": () => true }, { stopped: true })
    const log: string[] = []
    await repairsByItself(
      () => t.repairs,
      (line) => log.push(line)
    )()
    expect(t.ran).toEqual(["clean-old-versions"])
    expect(log).toEqual(["repaired: clean-old-versions"])
  })
})

describe("startModel", () => {
  const PLIST = "/home/u/Library/LaunchAgents/com.eido.llama-server.plist"
  const SMALL = "gui/501/com.eido.llama-server-small"
  const SMALL_PLIST =
    "/home/u/Library/LaunchAgents/com.eido.llama-server-small.plist"
  const absent = { code: 113, stdout: "", stderr: "Could not find service" }
  const model = (
    print: RunResult,
    options: {
      plist?: boolean
      uid?: undefined
      then?: RunResult
      /** What launchd says of the second, smaller model's agent, when it is installed. */
      small?: RunResult
    } = {}
  ) => {
    const calls: string[] = []
    return {
      calls,
      run: () =>
        startModel({
          uid: "uid" in options ? options.uid : 501,
          home: "/home/u",
          exec: (command, args) => {
            calls.push([command, ...args].join(" "))
            return Promise.resolve(
              args[0] !== "print"
                ? (options.then ?? ok())
                : args[1] === SMALL
                  ? (options.small ?? absent)
                  : print
            )
          },
          files: {
            exists: (path) =>
              path === PLIST
                ? options.plist === true
                : path === SMALL_PLIST && options.small !== undefined,
          },
        }),
    }
  }

  it("leaves a running server alone, starts a waiting one and loads one that is not loaded", async () => {
    const running = model(ok("\tstate = running\n"))
    expect(await running.run()).toBe(false)
    const waiting = model(ok("\tstate = waiting\n"))
    expect(await waiting.run()).toBe(true)
    expect(waiting.calls).toContain(
      "launchctl kickstart -k gui/501/com.eido.llama-server"
    )
    const unloaded = model(absent, { plist: true })
    expect(await unloaded.run()).toBe(true)
    expect(unloaded.calls).toContain(`launchctl bootstrap gui/501 ${PLIST}`)
  })

  it("starts the smaller model too, where there is one", async () => {
    const running = ok("\tstate = running\n")
    const both = model(running, { small: running })
    expect(await both.run()).toBe(false)
    const stopped = model(running, { small: ok("\tstate = waiting\n") })
    expect(await stopped.run()).toBe(true)
    expect(stopped.calls.at(-1)).toBe(`launchctl kickstart -k ${SMALL}`)
    const unloaded = model(running, { small: absent })
    expect(await unloaded.run()).toBe(true)
    expect(unloaded.calls.at(-1)).toBe(
      `launchctl bootstrap gui/501 ${SMALL_PLIST}`
    )
  })

  it("says what is missing instead of trying, and passes on launchd's own reason", async () => {
    await expect(model(absent).run()).rejects.toThrow(RepairRefused)
    await expect(model(absent, { uid: undefined }).run()).rejects.toThrow(
      /macOS only/
    )
    await expect(
      model(absent, {
        plist: true,
        then: { code: 5, stdout: "", stderr: "Input/output error" },
      }).run()
    ).rejects.toThrow("launchctl bootstrap: Input/output error")
  })
})
