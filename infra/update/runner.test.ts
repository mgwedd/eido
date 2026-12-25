import {
  closeSync,
  mkdtempSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { logFrom, openLog, WAITING, watchWorker, work } from "./runner.ts"
import { createWorld, NEW } from "./test-support.ts"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-runner-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe("the parent of the runner", () => {
  /** `takes`: at which hand-over launchd takes the login agent; never without one. */
  const watch = async (codes: (number | null)[], takes = 1) => {
    const starts: boolean[] = []
    const said: string[] = []
    const waits: number[] = []
    let handedOver = 0
    const code = await watchWorker({
      fresh: true,
      start: (fresh) => {
        starts.push(fresh)
        return Promise.resolve(codes.shift() ?? null)
      },
      handOver: () => {
        handedOver++
        if (handedOver === 1 && takes > 1)
          return Promise.reject(new Error("launchd said no"))
        return Promise.resolve(handedOver >= takes)
      },
      sleep: (ms) => {
        waits.push(ms)
        return Promise.resolve()
      },
      out: (line) => said.push(line),
    })
    return { code, starts, said, handedOver, waits }
  }

  it("lets a worker that ended be", async () => {
    expect(await watch([0])).toEqual({
      code: 0,
      starts: [true],
      said: [],
      handedOver: 0,
      waits: [],
    })
  })

  it("starts it again when it dies, to finish and not to begin anew", async () => {
    const { code, starts, said } = await watch([null, 1, 0])
    expect(code).toBe(0)
    expect(starts).toEqual([true, false, false])
    expect(said).toEqual([
      "update: the runner stopped (a signal)",
      "update: the runner stopped (1)",
    ])
  })

  it("hands over to the login agent's supervisor after a few times", async () => {
    const { code, starts, handedOver } = await watch([])
    expect(code).toBe(1)
    expect(handedOver).toBe(1)
    expect(starts).toHaveLength(5)
  })

  it("goes on itself, ever more slowly, for as long as there is no login agent to go on", async () => {
    const dies = Array.from({ length: 30 }, () => 1)
    const { code, starts, waits, said, handedOver } = await watch(
      [...dies, 0],
      Infinity
    )
    expect(code).toBe(0)
    expect(starts.filter((fresh) => fresh)).toHaveLength(1)
    expect(handedOver).toBe(26)
    expect(said.join("\n")).toContain("launchd said no")
    expect(waits.slice(0, 4)).toEqual([1_000, 1_000, 1_000, 1_000])
    expect(waits[4]).toBeGreaterThan(1_000)
    expect(Math.max(...waits)).toBe(5 * 60_000)
    expect(waits.at(-1)).toBe(5 * 60_000)
    // The login agent takes it back later: then this one is done.
    expect(await watch(dies, 3)).toMatchObject({ code: 1, handedOver: 3 })
  })

  it("does not leave a way back that has to wait to nobody", async () => {
    const { code, starts, said } = await watch([WAITING, WAITING, 0], Infinity)
    expect(code).toBe(0)
    expect(starts).toHaveLength(3)
    expect(said.join("\n")).not.toContain("stopped")
    expect((await watch([WAITING])).starts).toHaveLength(1)
  })
})

describe("the worker", () => {
  const run = async (at: string) => {
    const world = createWorld()
    world.write(world.journal())
    let stop: () => void = () => undefined
    const out = world.mac.out
    world.mac.out = (line) => {
      out(line)
      // Asked to stop just as this phase begins.
      if (line.includes(at)) stop()
    }
    const code = await work(
      world.mac,
      true,
      (handler) => {
        stop = handler
      },
      () => world.aborter.abort()
    )
    return { world, code }
  }

  it("stops when asked while it builds, and changes nothing", async () => {
    const { world, code } = await run("building it")
    expect(code).toBe(0)
    expect(world.history().last?.result).toBe("nothing_changed")
  })

  it("goes on when asked once eido is being replaced", async () => {
    const { world, code } = await run("copying")
    expect(code).toBe(0)
    expect(world.said.join("\n")).toContain("too far along")
    expect(world.history().last?.result).toBe("installed")
  })

  it("tells its parent when it has to be started again later", async () => {
    const world = createWorld({
      versions: { [NEW]: { schema: 2, migrates: "fails" } },
      restoreFails: 1,
    })
    world.write(world.journal())
    const again = (fresh: boolean) =>
      work(
        world.mac,
        fresh,
        () => undefined,
        () => undefined
      )
    expect(await again(true)).toBe(WAITING)
    expect(await again(false)).toBe(0)
    expect(world.history().last?.result).toBe("went_back")
  })

  it("has nothing to do without a journal", async () => {
    const world = createWorld()
    let stop: () => void = () => undefined
    await work(
      world.mac,
      false,
      (handler) => {
        stop = handler
      },
      () => world.aborter.abort()
    )
    stop()
    expect(world.said[0]).toBe("update: nothing to do")
    expect(world.aborter.signal.aborted).toBe(false)
  })
})

it("adds to its log, reads it from where it was, and starts a large one over", () => {
  const path = join(dir, "logs", "update.log")
  const add = (text: string) => {
    const file = openLog(path)
    writeSync(file, text)
    closeSync(file)
  }
  expect(logFrom(path, 0)).toBe("")
  add("é one\n")
  add("two\n")
  expect(logFrom(path, Buffer.byteLength("é one\n"))).toBe("two\n")
  if (process.platform !== "win32")
    expect(statSync(path).mode & 0o777).toBe(0o600)
  writeFileSync(path, "")
  truncateSync(path, 5 * 1024 * 1024)
  add("new\n")
  expect(logFrom(path, 0)).toBe("new\n")
})
