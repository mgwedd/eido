import { describe, expect, test } from "vitest"
import type { EntryStat, Lstat } from "../trusted-ancestors"
import { messagesReaderConfig } from "./config"

const OWNER = 501
const OTHER = 502
const SOCKET = "/srv/run/messages-reader/reader.sock"
const REFUSED =
  "EIDO_MESSAGES_READER_SOCKET must be a socket owned by EIDO_MESSAGES_READER_UID, with no group or world write bit, in directories only that uid or root can change"

type Kind = "dir" | "socket" | "file"
const entry = (kind: Kind, uid: number, mode: number): EntryStat => ({
  uid,
  mode,
  isDirectory: () => kind === "dir",
  isSocket: () => kind === "socket",
})
const failure = (code: string) => Object.assign(new Error(code), { code })

/** `/` and `/srv` root-owned, `/srv/run` and the reader's directory the owner's, the socket in it. */
function tree(
  overrides: Record<string, EntryStat | Error | undefined> = {}
): Lstat {
  const entries: Record<string, EntryStat | Error | undefined> = {
    "/": entry("dir", 0, 0o755),
    "/srv": entry("dir", 0, 0o755),
    "/srv/run": entry("dir", OWNER, 0o700),
    "/srv/run/messages-reader": entry("dir", OWNER, 0o700),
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

const env = (socket: string, uid: string) => ({
  EIDO_MESSAGES_READER_SOCKET: socket,
  EIDO_MESSAGES_READER_UID: uid,
})
const darwin = (lstat: Lstat) => ({ platform: "darwin" as const, lstat })
const read = (overrides: Record<string, EntryStat | Error | undefined> = {}) =>
  messagesReaderConfig(env(SOCKET, String(OWNER)), darwin(tree(overrides)))

describe("Messages reader config", () => {
  test("is absent when neither variable is set", () => {
    expect(messagesReaderConfig({}, darwin(tree()))).toEqual({})
  })

  test.each([
    ["only the socket", { EIDO_MESSAGES_READER_SOCKET: SOCKET }],
    ["only the uid", { EIDO_MESSAGES_READER_UID: "501" }],
  ])("refuses %s", (_name, partial) => {
    expect(() => messagesReaderConfig(partial, darwin(tree()))).toThrow(
      "EIDO_MESSAGES_READER_SOCKET and EIDO_MESSAGES_READER_UID must be set together"
    )
  })

  test("is absent on any platform but macOS, without reading the file system", () => {
    const untouched: Lstat = () => {
      throw new Error("the file system was read")
    }
    expect(
      messagesReaderConfig(env(SOCKET, String(OWNER)), {
        platform: "linux",
        lstat: untouched,
      })
    ).toEqual({})
  })

  test("accepts the owner's socket in the owner's directories", () => {
    expect(read()).toEqual({
      messagesReader: { socketPath: SOCKET, ownerUid: OWNER },
    })
  })

  test("accepts an absent socket when every directory above it is trusted", () => {
    expect(read({ [SOCKET]: undefined })).toEqual({
      messagesReader: { socketPath: SOCKET, ownerUid: OWNER },
    })
  })

  test("refuses a relative socket path, naming the reader's variable", () => {
    expect(() =>
      messagesReaderConfig(env("run/reader.sock", "501"), darwin(tree()))
    ).toThrow("EIDO_MESSAGES_READER_SOCKET must be an absolute path")
  })

  test.each(["abc", "-1", "01", "4294967296", "1.5"])(
    "refuses the uid %s",
    (uid) => {
      expect(() =>
        messagesReaderConfig(env(SOCKET, uid), darwin(tree()))
      ).toThrow("EIDO_MESSAGES_READER_UID must be a numeric uid")
    }
  )

  test("accepts the largest uid", () => {
    expect(
      messagesReaderConfig(
        env(SOCKET, "4294967295"),
        darwin(
          tree({
            "/srv/run": entry("dir", 0, 0o755),
            "/srv/run/messages-reader": entry("dir", 0, 0o755),
            [SOCKET]: entry("socket", 4294967295, 0o600),
          })
        )
      )
    ).toEqual({ messagesReader: { socketPath: SOCKET, ownerUid: 4294967295 } })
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
      { "/srv/run/messages-reader": entry("dir", OTHER, 0o700) },
    ],
    ["an unreadable socket", { [SOCKET]: failure("EACCES") }],
  ])("refuses %s", (_name, overrides) => {
    expect(() => read(overrides)).toThrow(REFUSED)
  })

  test("refuses an absent socket under a world-writable directory", () => {
    expect(() =>
      read({
        [SOCKET]: undefined,
        "/srv/run/messages-reader": entry("dir", OWNER, 0o777),
      })
    ).toThrow(REFUSED)
  })

  test("refuses an absent socket whose directory cannot be read", () => {
    expect(() =>
      read({ [SOCKET]: undefined, "/srv/run/messages-reader": undefined })
    ).toThrow(REFUSED)
  })
})
