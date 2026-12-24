import { EventEmitter } from "node:events"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { outcomeUnknown, sentNothing } from "../session-bridge/client"
import {
  runThingsScript,
  MAX_OUTPUT_BYTES,
  SCRIPT_TIMEOUT_MS,
  STOP_WAIT_MS,
  THINGS_WRITE_SCRIPTS,
} from "./runner"

const mocked = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock("node:child_process", () => ({ spawn: mocked.spawn }))

class Pipe extends EventEmitter {
  resume = vi.fn()
}

class Child extends EventEmitter {
  stdout = new Pipe()
  stderr = new Pipe()
  kill = vi.fn()
}

let child: Child

beforeEach(() => {
  child = new Child()
  mocked.spawn.mockReset().mockReturnValue(child)
})

describe("runThingsScript process handling", () => {
  test("resolves stdout on exit code 0", async () => {
    const promise = runThingsScript("list-areas", [])
    child.stdout.emit("data", Buffer.from("a-1\x1FArea1"))
    child.emit("close", 0)
    const result = await promise
    expect(result).toBe("a-1\x1FArea1")
    expect(mocked.spawn).toHaveBeenCalledWith(
      "/usr/bin/osascript",
      expect.arrayContaining([
        expect.stringContaining("list-areas.applescript"),
      ]),
      expect.objectContaining({ env: { PATH: "/usr/bin:/bin" } })
    )
  })

  test("rejects with automation_denied when stderr contains -1743", async () => {
    const promise = runThingsScript("list-areas", [])
    child.stderr.emit(
      "data",
      Buffer.from(
        "execution error: Not authorized to send Apple events (-1743)"
      )
    )
    child.emit("close", 1)
    await expect(promise).rejects.toMatchObject({
      code: "automation_denied",
    })
  })

  test("rejects with things_unavailable on non-zero exit", async () => {
    const promise = runThingsScript("list-areas", [])
    child.stderr.emit("data", Buffer.from("Application isn't running (-1719)"))
    child.emit("close", 1)
    const error = await promise.catch((e: unknown) => e)
    expect(error).toMatchObject({
      code: "things_unavailable",
      reason: undefined,
    })
  })

  test.each([
    [
      "not_open",
      "1:2: execution error: Things3 got an error: Application isn’t running. (-600)",
    ],
    [
      "not_open",
      "1:2: execution error: Things3 got an error: Connection is invalid. (-609)",
    ],
    [
      "timeout",
      "1:2: execution error: Things3 got an error: AppleEvent timed out. (-1712)",
    ],
  ])("names %s from osascript's error number", async (reason, stderr) => {
    const promise = runThingsScript("list-areas", [])
    child.stderr.emit("data", Buffer.from(`${stderr}\n`))
    child.emit("close", 1)
    await expect(promise).rejects.toMatchObject({
      code: "things_unavailable",
      reason,
    })
  })

  test("a number in the text of a to-do is not the error's number", async () => {
    const promise = runThingsScript("list-areas", [])
    child.stderr.emit(
      "data",
      Buffer.from(
        "1:2: execution error: Things3 got an error: Can’t get “Lorem (-600)”. (-1728)\n"
      )
    )
    child.emit("close", 1)
    const error = await promise.catch((e: unknown) => e)
    expect(error).toMatchObject({
      code: "things_unavailable",
      reason: undefined,
    })
  })

  test("rejects on process error event", async () => {
    const promise = runThingsScript("list-areas", [])
    child.emit("error", new Error("spawn ENOENT"))
    await expect(promise).rejects.toMatchObject({
      code: "things_unavailable",
    })
  })

  test("a read that overflows is killed and is a clean failure, not an unknown outcome", async () => {
    const promise = runThingsScript("list-areas", [])
    const hugeChunk = Buffer.alloc(MAX_OUTPUT_BYTES + 10, "x")
    child.stdout.emit("data", hugeChunk)
    expect(child.kill).toHaveBeenCalledWith("SIGKILL")
    child.emit("close", null)
    const error = await promise.catch((e: unknown) => e)
    expect(error).toMatchObject({
      code: "things_unavailable",
      message: "osascript output exceeded limit",
    })
    expect(outcomeUnknown(error)).toBe(false)
  })

  test.each([...THINGS_WRITE_SCRIPTS])(
    "a %s write that overflows is killed and is an unknown outcome (#1033)",
    async (script) => {
      const promise = runThingsScript(script, [])
      child.stdout.emit("data", Buffer.alloc(MAX_OUTPUT_BYTES + 10, "x"))
      expect(child.kill).toHaveBeenCalledWith("SIGKILL")
      const error = await promise.catch((e: unknown) => e)
      expect(error).toMatchObject({ code: "things_unavailable" })
      expect(outcomeUnknown(error)).toBe(true)
      expect(sentNothing(error)).toBe(false)
    }
  )

  test("a write whose output stays at the limit is not an overflow", async () => {
    const promise = runThingsScript("add-todo", [])
    child.stdout.emit("data", Buffer.alloc(MAX_OUTPUT_BYTES, "x"))
    child.emit("close", 0)
    expect(await promise).toHaveLength(MAX_OUTPUT_BYTES)
    expect(child.kill).not.toHaveBeenCalled()
  })

  test("kills process and rejects on timeout", async () => {
    vi.useFakeTimers()
    try {
      const promise = runThingsScript("list-areas", [])
      vi.advanceTimersByTime(SCRIPT_TIMEOUT_MS)
      expect(child.kill).toHaveBeenCalledWith("SIGKILL")
      child.emit("close", null)
      const error = await promise.catch((e: unknown) => e)
      expect(error).toMatchObject({
        code: "things_unavailable",
        reason: "timeout",
      })
      // A script killed at its limit may already have changed Things (#926).
      expect(outcomeUnknown(error)).toBe(true)
      expect(sentNothing(error)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  test("a read runs as long as it is allowed to, and no longer", async () => {
    vi.useFakeTimers()
    try {
      const promise = runThingsScript("list-todos", ["Anytime"], {
        timeoutMs: 45_000,
      })
      vi.advanceTimersByTime(44_999)
      expect(child.kill).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(child.kill).toHaveBeenCalledWith("SIGKILL")
      child.emit("close", null)
      await expect(promise).rejects.toMatchObject({ reason: "timeout" })
    } finally {
      vi.useRealTimers()
    }
  })

  test("a stopped read fails only once its process is gone, or after a second", async () => {
    vi.useFakeTimers()
    try {
      const outcome = async () => {
        let failed = false
        runThingsScript("list-tags").catch(() => (failed = true))
        await vi.advanceTimersByTimeAsync(SCRIPT_TIMEOUT_MS)
        return () => failed
      }
      const closed = await outcome()
      expect(closed()).toBe(false)
      child.emit("close", null)
      await vi.advanceTimersByTimeAsync(0)
      expect(closed()).toBe(true)

      const stuck = await outcome()
      await vi.advanceTimersByTimeAsync(STOP_WAIT_MS - 1)
      expect(stuck()).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(stuck()).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  test("a script that exits with a failure status is not an unknown outcome", async () => {
    const promise = runThingsScript("add-todo", [])
    child.stderr.emit("data", Buffer.from("synthetic failure"))
    child.emit("close", 1)
    const error = await promise.catch((e: unknown) => e)
    expect(error).toMatchObject({ code: "things_unavailable" })
    expect(outcomeUnknown(error)).toBe(false)
  })
})
