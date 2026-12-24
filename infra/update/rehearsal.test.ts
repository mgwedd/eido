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
    `the end "${result}" (log: ${mac.log().slice(-1500)})`,
    40_000,
    async () => {
      try {
        const { run, last } = await view()
        return run === undefined && last?.result === result
      } catch {
        return false
      }
    }
  )

/** Looks, signs the offer with the owner's key and starts it; the answer. */
async function approve() {
  await mac.ask("POST", "/update/look")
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
  }, 60_000)

  afterAll(() => {
    try {
      mac.powerCut()
    } finally {
      mac.remove()
    }
  })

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
  }, 60_000)

  it("goes back by itself from a signed update whose migration fails halfway", async () => {
    const good = mac.current()
    const bad = mac.commit({ schema: 3, gate: "fails" }, "fix: worse")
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
  }, 60_000)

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
  }, 60_000)

  it("goes on when only the runner is killed, and installs the next good version", async () => {
    const good = mac.commit({ schema: 3, gate: "good" }, "feat: better")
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
  }, 60_000)

  it("refuses a checkout that is older than what runs", () => {
    mac.git("checkout", "--quiet", "HEAD~2")
    const refused = mac.stack("update")
    expect(refused.code).toBe(1)
    expect(refused.text).toContain("older than")
  }, 30_000)
})
