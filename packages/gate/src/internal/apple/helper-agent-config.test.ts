import { describe, expect, test } from "vitest"
import type { EntryStat, Lstat } from "../trusted-ancestors"
import { eventKitAgentConfig } from "./helper-agent-config"

const OWNER = 501
const OTHER = 502
const SOCKET = "/srv/run/eventkit-helper/helper.sock"
const REFUSED =
  "EIDO_EVENTKIT_HELPER_SOCKET must be a socket owned by the gate's user, with no group or world write bit, in directories only that user or root can change"

type Kind = "dir" | "socket" | "file"
const entry = (kind: Kind, uid: number, mode: number): EntryStat => ({
  uid,
  mode,
  isDirectory: () => kind === "dir",
  isSocket: () => kind === "socket",
})
const failure = (code: string) => Object.assign(new Error(code), { code })

/** `/` and `/srv` root-owned, `/srv/run` and the agent's directory the owner's, the socket in it. */
function tree(
  overrides: Record<string, EntryStat | Error | undefined> = {}
): Lstat {
  const entries: Record<string, EntryStat | Error | undefined> = {
    "/": entry("dir", 0, 0o755),
    "/srv": entry("dir", 0, 0o755),
    "/srv/run": entry("dir", OWNER, 0o700),
    "/srv/run/eventkit-helper": entry("dir", OWNER, 0o700),
    [SOCKET]: entry("socket", OWNER, 0o600),
    ...overrides,
  }
  return (path) => {
    const found = entries[path]
    if (found === undefined) throw failure("ENOENT")
    if (found instanceof Error) throw found
    return found
  }
}

const env = (socket: string) => ({ EIDO_EVENTKIT_HELPER_SOCKET: socket })
const darwin = (lstat: Lstat, uid: number | undefined = OWNER) => ({
  platform: "darwin" as const,
  lstat,
  uid,
})
const read = (overrides: Record<string, EntryStat | Error | undefined> = {}) =>
  eventKitAgentConfig(env(SOCKET), darwin(tree(overrides)))

describe("EventKit Helper agent config", () => {
  test("is absent when the socket is not set", () => {
    expect(eventKitAgentConfig({}, darwin(tree()))).toEqual({})
  })

  test("is absent on any platform but macOS, without reading the file system", () => {
    const untouched: Lstat = () => {
      throw new Error("the file system was read")
    }
    expect(
      eventKitAgentConfig(env(SOCKET), {
        platform: "linux",
        lstat: untouched,
        uid: OWNER,
      })
    ).toEqual({})
  })

  test("accepts the gate user's socket in the gate user's directories", () => {
    expect(read()).toEqual({
      eventKitAgent: { socketPath: SOCKET, ownerUid: OWNER },
    })
  })

  test("accepts an absent socket when every directory above it is trusted", () => {
    expect(read({ [SOCKET]: undefined })).toEqual({
      eventKitAgent: { socketPath: SOCKET, ownerUid: OWNER },
    })
  })

  test("refuses a relative socket path, naming the agent's variable", () => {
    expect(() =>
      eventKitAgentConfig(env("run/helper.sock"), darwin(tree()))
    ).toThrow("EIDO_EVENTKIT_HELPER_SOCKET must be an absolute path")
  })

  test("refuses a host with no POSIX user", () => {
    expect(() =>
      eventKitAgentConfig(env(SOCKET), { ...darwin(tree()), uid: undefined })
    ).toThrow("EIDO_EVENTKIT_HELPER_SOCKET needs a POSIX user")
  })

  test.each([
    ["another uid's socket", { [SOCKET]: entry("socket", OTHER, 0o600) }],
    ["a group-writable socket", { [SOCKET]: entry("socket", OWNER, 0o620) }],
    [
      "a file in place of the socket",
      { [SOCKET]: entry("file", OWNER, 0o600) },
    ],
    [
      "a directory another uid owns",
      { "/srv/run/eventkit-helper": entry("dir", OTHER, 0o700) },
    ],
    ["an unreadable socket", { [SOCKET]: failure("EACCES") }],
  ])("refuses %s", (_name, overrides) => {
    expect(() => read(overrides)).toThrow(REFUSED)
  })

  test("refuses an absent socket under a world-writable directory", () => {
    expect(() =>
      read({
        [SOCKET]: undefined,
        "/srv/run/eventkit-helper": entry("dir", OWNER, 0o777),
      })
    ).toThrow(REFUSED)
  })
})
