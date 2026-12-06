import type * as NodeFs from "node:fs"
import { beforeEach, expect, test, vi } from "vitest"
import { answeringBridge } from "../session-bridge/fake-session-bridge.test-support"
import { bridgeThingsRunner } from "./runner"

// Counts every read of the file system the runner makes through `node:fs`.
const reads = vi.hoisted(() => ({ readFileSync: 0, readdirSync: 0 }))
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>()
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      reads.readFileSync += 1
      return actual.readFileSync(...args)
    },
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      reads.readdirSync += 1
      return actual.readdirSync(...args)
    },
  }
})

const LIST_AREAS_SHA256 =
  "9a55833b22dc537d9472b9f97e625d0c24f898e88bb9ce275bc47dbc193ef390"

beforeEach(() => {
  reads.readFileSync = 0
  reads.readdirSync = 0
})

test("the scripts are read when the runner is made, none when it runs", async () => {
  const bridge = answeringBridge({ ok: true, result: { stdoutBase64: "" } })
  const run = bridgeThingsRunner(bridge)
  expect(reads.readdirSync).toBe(1)
  expect(reads.readFileSync).toBeGreaterThan(0)
  reads.readFileSync = 0
  reads.readdirSync = 0

  await run("list-areas")

  expect(reads).toEqual({ readFileSync: 0, readdirSync: 0 })
  expect(bridge.requests).toEqual([
    { op: "things", script: "list-areas", sha256: LIST_AREAS_SHA256, argv: [] },
  ])
})

test.each(["no-such-script", "../runner", "list-areas.applescript", ""])(
  "the script %j is not in the table and is refused with no file read and nothing sent",
  async (name) => {
    const bridge = answeringBridge({ ok: true, result: { stdoutBase64: "" } })
    const run = bridgeThingsRunner(bridge)
    reads.readFileSync = 0
    reads.readdirSync = 0

    await expect(run(name)).rejects.toMatchObject({
      code: "things_unavailable",
      message: "Unknown Things script",
    })

    expect(reads).toEqual({ readFileSync: 0, readdirSync: 0 })
    expect(bridge.requests).toEqual([])
  }
)
