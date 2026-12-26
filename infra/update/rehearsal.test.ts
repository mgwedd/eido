// The whole update with nothing in memory: real git, files, databases, signals and processes, the
// real supervisor and the real runner, on a small eido (rehearsal.test-support.ts).
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { validateStackUpdate, type StackUpdate } from "@eido/schemas"

import { offerPayload } from "./offer.ts"
import { createDevice, signUpdate } from "./signing.test-support.ts"
import {
  createRehearsal,
  until,
  type Rehearsal,
} from "./rehearsal.test-support.ts"

const device = createDevice()
let mac: Rehearsal
let first = ""

const view = async (): Promise<StackUpdate> => {
  const checked = validateStackUpdate((await mac.ask("GET", "/update")).body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

/** The update that ran is over and the supervisor launchd runs answers again. */
const over = (result: string) =>
  until(
    () => `the end "${result}" (log: ${mac.log().slice(-1500)})`,
    60_000,
    async () => {
      try {
        const { run, last } = await view()
        return run === undefined && last?.result === result
      } catch {
        return false
      }
    }
  )

/** The runner and its parent die at once. */
function killRunner() {
  for (const pid of mac.processes())
    if (mac.commandLine(pid).includes("runner-main"))
      process.kill(pid, "SIGKILL")
}

/** Looks for a newer version; a supervisor asks GitHub once a minute at most, so a new one does. */
async function look() {
  mac.restartSupervisor()
  await until("a look", 15_000, async () => {
    try {
      return (await mac.ask("POST", "/update/look")).status === 202
    } catch {
      return false
    }
  })
  await until("its end", 15_000, async () => !(await view()).looking)
}

/** Looks, signs the offer with the owner's key and starts it; the answer. */
async function approve() {
  await look()
  await until(
    "an offer",
    15_000,
    async () => (await view()).offer !== undefined
  )
  const { offer } = await view()
  if (offer === undefined) throw new Error("no offer")
  return {
    offer,
    answer: await mac.ask(
      "POST",
      "/update/start",
      signUpdate(device, offerPayload(offer))
    ),
  }
}

// It needs /proc, and must never come near a real launchd.
describe.skipIf(process.platform !== "linux")("a rehearsal", () => {
  beforeAll(async () => {
    mac = await createRehearsal()
    first = mac.commit({ schema: 1, gate: "good" }, "feat: the first eido")
    expect(mac.run(["pnpm", "install"])).toMatchObject({ code: 0 })
    // Today's layout: the login agent runs the checkout.
    const installed = mac.stack("install")
    expect(installed, installed.text).toMatchObject({ code: 0 })
    await until(
      "the checkout's eido",
      30_000,
      async () => (await mac.served()) === first
    )
    mac.enrol(device)
  }, 120_000)

  afterAll(() => {
    try {
      mac.powerCut()
    } finally {
      mac.remove()
    }
  })

  it("stops nothing for a first update while the version before cannot be made ready to go back to", async () => {
    mac.commit({ schema: 2, gate: "fails" }, "fix: this would not start")
    mac.holdPackages(first)
    const refused = mac.stack("update")
    mac.holdPackages()
    expect(refused.code, refused.text).toBe(1)
    expect(refused.text).toContain(
      "the version before could not be made ready to go back to"
    )
    expect(refused.text).not.toContain("stopping eido")
    expect(refused.text).toContain("Nothing was changed")
    expect(await mac.served()).toBe(first)
    expect(mac.current()).toBeUndefined()
  }, 120_000)

  it("moves today's checkout over to versions, from the terminal", async () => {
    const second = mac.commit(
      { schema: 2, gate: "good" },
      "feat(web): something new (#12)",
      "a-new-thing"
    )
    expect(mac.plist()).toContain(`${mac.checkout}/infra/stack`)
    const done = mac.stack("update")
    expect(done, done.text).toMatchObject({ code: 0 })
    expect(done.text).toContain(`eido now runs ${second.slice(0, 7)}`)

    expect(mac.current()).toBe(second)
    expect(await mac.served()).toBe(second)
    expect(mac.plist()).toContain("/app/current/infra/stack")
    expect(mac.plist()).not.toContain("/app/versions/")
    expect(mac.query("gate", "PRAGMA user_version")).toBe(2)
    expect(mac.query("gate", "SELECT text FROM notes")).toBe("kept")
    // The version before is ready to go back to, though it never had a directory.
    expect(mac.versions()).toEqual([first, second].sort())
    // The checkout's own commands are the installed version's from now on.
    const status = mac.stack("status")
    expect(status, status.text).toMatchObject({ code: 0 })
    const { last } = await view()
    expect(last).toMatchObject({
      result: "installed",
      news: [{ title: "a-new-thing" }],
    })
  }, 120_000)

  it("goes back by itself from a signed update whose migration fails halfway", async () => {
    const good = mac.current()
    // It also brings a database that nothing had before.
    const bad = mac.commit({ schema: 3, gate: "fails", third: 7 }, "fix: worse")
    mac.checks.set(bad, "success")
    const { offer, answer } = await approve()
    expect(offer).toMatchObject({
      commit: bad,
      from: good,
      details: ["Worse"],
      databaseChanges: true,
    })
    expect(answer.status).toBe(202)
    // The same signature again starts nothing.
    const again = await mac.ask(
      "POST",
      "/update/start",
      signUpdate(device, offerPayload(offer))
    )
    expect(again.status).toBe(409)
    await over("went_back")
    expect(mac.current()).toBe(good)
    expect(await mac.served()).toBe(good)
    expect((await view()).last).toMatchObject({ commit: bad, from: good })
    // The failed migration had emptied this table.
    expect(mac.query("gate", "SELECT text FROM notes")).toBe("kept")
    expect(mac.query("gate", "PRAGMA user_version")).toBe(2)
    expect(mac.query("core", "PRAGMA user_version")).toBe(2)
    expect(mac.versions()).not.toContain(bad)
    expect(mac.hasDatabase("third")).toBe(false)
    await until("nothing left", 5_000, () => mac.leftovers().length === 0)

    // The next look does not offer it by itself.
    await look()
    expect(await view()).toMatchObject({ wentBackFrom: bad })
    expect((await view()).offer).toBeUndefined()
    await mac.ask("POST", "/update/again")
    expect((await view()).offer?.commit).toBe(bad)
  }, 120_000)

  it("goes back after a power cut in the middle of a trial that never answers", async () => {
    const good = mac.current()
    const mute = mac.commit({ schema: 3, gate: "hangs" }, "fix: quiet")
    mac.checks.set(mute, "success")
    expect((await approve()).answer.status).toBe(202)
    await until("the trial's migration", 30_000, () => {
      try {
        return mac.query("gate", "PRAGMA user_version") === 3
      } catch {
        return false
      }
    })
    mac.powerCut()
    expect(mac.query("gate", "PRAGMA user_version")).toBe(3)
    mac.logIn()
    await over("went_back")
    expect(mac.current()).toBe(good)
    expect(await mac.served()).toBe(good)
    expect(mac.query("gate", "PRAGMA user_version")).toBe(2)
  }, 120_000)

  it("goes on when only the runner is killed, and installs the next good version", async () => {
    const good = mac.commit(
      { schema: 3, gate: "good", third: 7 },
      "feat: better"
    )
    mac.checks.set(good, "success")
    expect((await approve()).answer.status).toBe(202)
    const workers = () =>
      mac.processes().filter((pid) => mac.commandLine(pid).includes("--worker"))
    await until("the runner", 15_000, () => workers().length > 0)
    for (const pid of workers()) process.kill(pid, "SIGKILL")
    // Its parent starts it again, and it says what it can vouch for.
    await over("nothing_changed")
    expect(await mac.served()).not.toBe(good)
    expect((await approve()).answer.status).toBe(202)
    await over("installed")
    expect(mac.current()).toBe(good)
    expect(await mac.served()).toBe(good)
    expect(mac.query("gate", "PRAGMA user_version")).toBe(3)
    expect(mac.query("gate", "SELECT text FROM notes")).toBe("kept")
    expect(mac.query("third", "PRAGMA user_version")).toBe(7)
    // The copies are gone with the update; the version before stays.
    await until("nothing left", 5_000, () => mac.leftovers().length === 0)
    expect(mac.versions()).toHaveLength(2)
  }, 120_000)

  it("goes back within seconds from a version that dies as soon as it is live", async () => {
    const good = mac.current()
    const dead = mac.commit(
      { schema: 4, gate: "crashes", third: 8 },
      "fix: gone at once"
    )
    mac.checks.set(dead, "success")
    expect((await approve()).answer.status).toBe(202)
    await over("went_back")
    expect((await view()).last?.why).toBe("did_not_start")
    expect(await mac.served()).toBe(good)
    expect(mac.query("gate", "PRAGMA user_version")).toBe(3)
    expect(mac.query("third", "PRAGMA user_version")).toBe(7)
  }, 120_000)

  it("never takes away the version that runs, whatever was changed about it", async () => {
    const good = mac.current() ?? ""
    // Edited, and the documented command run for it: built again in place.
    mac.webEnv("# a comment\n")
    mac.git("checkout", "--quiet", good)
    const again = mac.stack("update")
    expect(again, again.text).toMatchObject({ code: 0 })
    expect(again.text).toContain("starting it again")
    expect(mac.log("stack.out.log")).toContain("turbo run build")
    mac.git("checkout", "--quiet", "main")
    // Edited once more, and nothing run for it.
    mac.webEnv("# another comment\n")

    const next = mac.commit({ schema: 3, gate: "good", third: 7 }, "feat: more")
    mac.checks.set(next, "success")
    // Were it built once more, this would stop it at its worst moment.
    mac.hold("build", good)
    expect((await approve()).answer.status).toBe(202)
    let watched = 0
    await until("the new version", 40_000, () => {
      if (mac.current() !== good) return true
      expect(mac.startable()).toBe(true)
      watched++
      return false
    })
    expect(watched).toBeGreaterThan(5)
    await over("installed")
    expect(await mac.served()).toBe(next)
  }, 120_000)

  it("starts what ran after a power cut while the next version is built", async () => {
    const good = mac.current()
    mac.letGo()
    const next = mac.commit({ schema: 3, gate: "good", third: 7 }, "feat: slow")
    mac.checks.set(next, "success")
    mac.hold("build", next)
    expect((await approve()).answer.status).toBe(202)
    await until(
      "the build",
      30_000,
      async () => (await view()).run?.phase === "building"
    )
    mac.powerCut()
    expect(mac.startable()).toBe(true)
    mac.letGo()
    mac.logIn()
    await over("nothing_changed")
    await until("eido", 20_000, async () => (await mac.served()) === good)
    expect(mac.leftovers()).toEqual([])
  }, 120_000)

  it("leaves eido stopped when its owner stops it while the next version is built", async () => {
    const good = mac.current()
    const [next = ""] = [...mac.checks.keys()].slice(-1)
    mac.hold("build", next)
    expect((await approve()).answer.status).toBe(202)
    await until(
      "the build",
      30_000,
      async () => (await view()).run?.phase === "building"
    )
    const stopped = mac.stack("stop")
    expect(stopped, stopped.text).toMatchObject({ code: 0 })
    expect(stopped.text).toContain("eido stays stopped")
    mac.letGo()
    await over("nothing_changed")
    expect((await view()).last?.why).toBe("stopped")
    expect(await mac.served()).toBeUndefined()
    expect(mac.current()).toBe(good)
    const started = mac.stack("restart")
    expect(started, started.text).toMatchObject({ code: 0 })
    expect(await mac.served()).toBe(good)
  }, 120_000)

  it("can update again after a cut in the last seconds of an update", async () => {
    const [next = ""] = [...mac.checks.keys()].slice(-1)
    mac.hold("tidy")
    expect((await approve()).answer.status).toBe(202)
    await over("installed")
    expect(await mac.served()).toBe(next)
    // Its end is written, and the runner still tidies up.
    expect(mac.leftovers()).toEqual(["update.json"])
    mac.powerCut()
    mac.letGo()
    expect(mac.leftovers()).toEqual(["update.json"])
    mac.logIn()
    await until("eido", 20_000, async () => (await mac.served()) === next)

    const later = mac.commit(
      { schema: 3, gate: "good", third: 7 },
      "feat: last"
    )
    mac.checks.set(later, "success")
    const { answer } = await approve()
    expect(answer).toMatchObject({ status: 202 })
    await until(
      "the last version",
      40_000,
      async () => (await mac.served()) === later
    )
    await over("installed")
    await until("nothing left", 5_000, () => mac.leftovers().length === 0)
  }, 120_000)

  it("goes back to a version that lost its packages while it ran, by making it again", async () => {
    const good = mac.current()
    const schema = mac.query("gate", "PRAGMA user_version")
    mac.lose("apps/web/node_modules")
    const bad = mac.commit(
      { schema: 4, gate: "fails", third: 7 },
      "fix: worse again"
    )
    mac.checks.set(bad, "success")
    expect((await approve()).answer.status).toBe(202)
    await over("went_back")
    expect(mac.log()).toContain("the version that runs lacks files")
    expect(mac.current()).toBe(good)
    expect(await mac.served()).toBe(good)
    expect(mac.query("gate", "PRAGMA user_version")).toBe(schema)
  }, 120_000)

  it("finishes making that version again when everything that did is killed", async () => {
    const good = mac.current() ?? ""
    mac.lose("apps/web/node_modules")
    const bad = mac.commit(
      { schema: 4, gate: "fails", third: 7 },
      "fix: worse than ever"
    )
    mac.checks.set(bad, "success")
    mac.hold("install", good)
    expect((await approve()).answer.status).toBe(202)
    const inHome = (what: string) =>
      mac.processes().filter((pid) => mac.commandLine(pid).includes(what))
    const installs = () => inHome("/bin/pnpm\0install")
    await until(
      "its packages again",
      60_000,
      () => mac.current() === bad && installs().length > 0
    )
    killRunner()
    for (const pid of installs()) process.kill(pid, "SIGKILL")
    mac.letGo()
    await over("went_back")
    expect(mac.current()).toBe(good)
    expect(await mac.served()).toBe(good)
  }, 120_000)

  it("stops a part of the trial that nothing says is running before it puts the databases back", async () => {
    const good = mac.current()
    const schema = mac.query("gate", "PRAGMA user_version")
    // A launcher that dies between starting the gate and writing down its process.
    const putBack = mac.change(
      "stack/cli.ts",
      "      unnamed = launched.pid\n",
      '      if (spec.env["EIDO_TRIAL"] === "1") process.exit(1)\n'
    )
    const cut = mac.commit(
      { schema: 4, gate: "hangs", third: 7 },
      "fix: lost on the way"
    )
    putBack()
    mac.checks.set(cut, "success")
    expect((await approve()).answer.status).toBe(202)
    await over("went_back")
    expect(mac.log()).toContain("ran without a pid file")
    expect(await mac.served()).toBe(good)
    expect(mac.query("gate", "PRAGMA user_version")).toBe(schema)
    expect(
      mac.processes().filter((pid) => mac.commandLine(pid).includes(cut))
    ).toEqual([])
  }, 120_000)

  it("lets no trial touch the databases once the runner that asked for it is gone", async () => {
    const good = mac.current()
    const slow = mac.commit(
      { schema: 4, gate: "good", third: 7 },
      "fix: slow to begin"
    )
    mac.checks.set(slow, "success")
    expect((await approve()).answer.status).toBe(202)
    await until("the end of the old eido", 30_000, () =>
      ["stopping", "copying", "trying"].includes(mac.phase() ?? "")
    )
    mac.slowTailscale(4)
    await until("the trial", 30_000, () => mac.phase() === "trying")
    for (const pid of mac.processes())
      if (mac.commandLine(pid).includes("--worker"))
        process.kill(pid, "SIGKILL")
    mac.slowTailscale(0)
    await over("went_back")
    // Longer than the trial needed to come to its first part.
    await new Promise((resolve) => setTimeout(resolve, 5_000))
    expect(await mac.served()).toBe(good)
    expect(mac.query("gate", "PRAGMA user_version")).toBe(3)
    expect(mac.query("core", "PRAGMA user_version")).toBe(3)
  }, 120_000)

  it("goes on through the login agent when the runner and what watches it are both killed", async () => {
    const good = mac.current()
    const mute = mac.commit(
      { schema: 4, gate: "hangs", third: 7 },
      "fix: quiet again"
    )
    mac.checks.set(mute, "success")
    expect((await approve()).answer.status).toBe(202)
    // What waits for the end of an update and goes on with it when nobody else does.
    await until("the login agent in the trial", 30_000, () => {
      return mac.phase() === "trying" && mac.agentLoaded()
    })
    const putRight = mac.breakSettings()
    killRunner()
    // The end of the update starts eido, so nobody is told that it stays stopped.
    const stopped = mac.stack("stop")
    expect(stopped.code, stopped.text).toBe(1)
    expect(stopped.text).toContain("pnpm stack:update to finish it")
    // Nobody can finish it without the settings, and those who tried do not pile up meanwhile.
    const before = mac.log().length
    await until("the end of those who tried", 40_000, () =>
      mac.log().slice(before).includes("the login agent goes on with it")
    )
    putRight()
    await over("went_back")
    expect(await mac.served()).toBe(good)
    expect(mac.query("gate", "PRAGMA user_version")).toBe(3)
  }, 120_000)

  it("refuses a checkout that is older than what runs", () => {
    mac.git("checkout", "--quiet", first)
    const refused = mac.stack("update")
    expect(refused.code).toBe(1)
    expect(refused.text).toContain("older than")
  }, 30_000)
})
