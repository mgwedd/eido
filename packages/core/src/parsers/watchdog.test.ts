import { describe, expect, it } from "vitest"
import {
  check,
  isAlive,
  killChild,
  mustDie,
  startWatchdog,
  watchArgs,
  watchFromArgv,
  watchThread,
} from "./watchdog"

const errno = (code: string) => Object.assign(new Error(code), { code })

describe("watchFromArgv", () => {
  it("reads the parent and deadline the parent passed", () => {
    expect(
      watchFromArgv([
        "node",
        "/entry.ts",
        "/job.json",
        "--parse-parent=41",
        "--parse-deadline=1700000000000",
      ])
    ).toEqual({ parent: 41, deadline: 1_700_000_000_000 })
  })

  it("round-trips what watchArgs writes", () => {
    expect(watchFromArgv(watchArgs({ parent: 7, deadline: 99 }))).toEqual({
      parent: 7,
      deadline: 99,
    })
  })

  it("is null in a process started without the flags", () => {
    expect(watchFromArgv(["node", "/script.ts"])).toBeNull()
    expect(watchFromArgv(["--parse-parent=41"])).toBeNull()
    expect(watchFromArgv(["--parse-deadline=5"])).toBeNull()
  })

  it("rejects values that are not positive safe integers", () => {
    expect(watchFromArgv(["--parse-parent=0", "--parse-deadline=5"])).toBeNull()
    expect(
      watchFromArgv(["--parse-parent=-3", "--parse-deadline=5"])
    ).toBeNull()
    expect(
      watchFromArgv(["--parse-parent=4.5", "--parse-deadline=5"])
    ).toBeNull()
    expect(watchFromArgv(["--parse-parent=41", "--parse-deadline="])).toBeNull()
    expect(
      watchFromArgv(["--parse-parent=41", "--parse-deadline=1e9"])
    ).toBeNull()
    expect(
      watchFromArgv([
        "--parse-parent=41",
        "--parse-deadline=99999999999999999999",
      ])
    ).toBeNull()
  })
})

describe("isAlive", () => {
  it("is true when the probe succeeds", () => {
    expect(isAlive(5, () => true)).toBe(true)
  })

  it("is false only when the process does not exist", () => {
    expect(
      isAlive(5, () => {
        throw errno("ESRCH")
      })
    ).toBe(false)
  })

  it("counts a denied probe as alive", () => {
    expect(
      isAlive(5, () => {
        throw errno("EPERM")
      })
    ).toBe(true)
  })

  it("sends signal 0, so the probe kills nothing", () => {
    const sent: unknown[] = []
    isAlive(5, (pid, signal) => sent.push([pid, signal]))
    expect(sent).toEqual([[5, 0]])
  })
})

describe("mustDie", () => {
  const watch = { parent: 41, deadline: 1000 }
  const alive = () => true

  it("lets a child live while its parent runs and the deadline is ahead", () => {
    expect(mustDie(watch, 999, 41, alive)).toBe(false)
  })

  it("kills at the deadline", () => {
    expect(mustDie(watch, 1000, 41, alive)).toBe(true)
  })

  it("kills a child that was re-parented", () => {
    expect(mustDie(watch, 0, 1, alive)).toBe(true)
  })

  it("kills a child whose parent is gone though its parent id did not change", () => {
    expect(mustDie(watch, 0, 41, () => false)).toBe(true)
  })
})

describe("killChild", () => {
  it("kills the whole process group on POSIX", () => {
    const sent: unknown[] = []
    killChild("darwin", 77, (pid, signal) => sent.push([pid, signal]))
    expect(sent).toEqual([[-77, "SIGKILL"]])
  })

  it("kills the process alone on Windows", () => {
    const sent: unknown[] = []
    killChild("win32", 77, (pid, signal) => sent.push([pid, signal]))
    expect(sent).toEqual([[77, "SIGKILL"]])
  })
})

describe("check", () => {
  it("kills the child's group once the deadline has passed", () => {
    const sent: unknown[] = []
    check({ parent: process.ppid, deadline: 1 }, (pid, signal) =>
      sent.push([pid, signal])
    )
    expect(sent).toContainEqual([
      process.platform === "win32" ? process.pid : -process.pid,
      "SIGKILL",
    ])
  })

  it("only probes the parent while the child may live", () => {
    const sent: unknown[] = []
    check(
      { parent: process.ppid, deadline: Date.now() + 60_000 },
      (pid, signal) => sent.push([pid, signal])
    )
    expect(sent).toEqual([[process.ppid, 0]])
  })
})

describe("watchThread", () => {
  it("does nothing without a watch", () => {
    expect(watchThread({ parent: "41" })).toBeNull()
    expect(watchThread(null)).toBeNull()
  })

  it("keeps checking a live watch", () => {
    const timer = watchThread({
      parent: process.ppid,
      deadline: Date.now() + 60_000,
    })
    expect(timer).not.toBeNull()
    if (timer !== null) clearInterval(timer)
  })
})

describe("startWatchdog", () => {
  it("starts a thread that does not hold the process open", async () => {
    const thread = startWatchdog({
      parent: process.ppid,
      deadline: Date.now() + 60_000,
    })
    await new Promise((resolve) => thread.once("online", resolve))
    expect(thread.threadId).toBeGreaterThan(0)
    await thread.terminate()
  })
})
