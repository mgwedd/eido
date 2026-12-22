import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FILE, fakeReader } from "./fake-reader.test-support"
import type { FakeReader } from "./fake-reader.test-support"
import { createDriveReader, DriveError, readerCommand } from "./reader"
import type { DriveReader } from "./reader"

const LINK = { token: "TOKEN1", key: "secret-key", password: "own words" }

let fake: FakeReader
let reader: DriveReader
beforeEach(() => {
  fake = fakeReader()
  reader = createDriveReader({ command: fake.command })
})
afterEach(() => {
  reader.close()
  fake.cleanup()
})

async function failure(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (error) {
    if (error instanceof DriveError) return error.code
    throw error
  }
  throw new Error("nothing failed")
}
const ops = () => fake.requests().map((request) => request["op"])

describe("the reader process", () => {
  it("gets the link on standard input, and nothing of the gate's environment", async () => {
    vi.stubEnv("EIDO_TEST_SECRET", "x")
    const listing = await reader.list(LINK)
    vi.unstubAllEnvs()
    expect(listing).toEqual({ files: [FILE], unreadable: 0, truncated: false })
    const [start, open] = fake.requests()
    expect(start?.["env"]).not.toContain("EIDO_TEST_SECRET")
    expect(start?.["env"]).not.toContain("HOME")
    expect(open).toEqual({
      op: "open",
      url: "https://drive.proton.me/urls/TOKEN1#secret-key",
      password: "own words",
    })
    expect(JSON.stringify(readerCommand())).not.toContain("secret")
  })

  it("stays open for reads of the same folder, and is started again for another or a new listing", async () => {
    await reader.list(LINK)
    expect(await reader.read(LINK, FILE.id)).toBe(
      Buffer.from("hello").toString("base64")
    )
    await reader.read(LINK, FILE.id)
    expect(ops()).toEqual(["start", "open", "list", "read", "read"])
    await reader.read({ token: "TOKEN2", key: "k" }, FILE.id)
    expect(ops().slice(5)).toEqual(["start", "open", "list", "read"])
    await reader.list(LINK)
    expect(ops().slice(9)).toEqual(["start", "open", "list"])
  })

  it("is ended when nothing is asked of it for a while", async () => {
    const quick = createDriveReader({ command: fake.command, idleMs: 1 })
    await quick.list(LINK)
    await new Promise((resolve) => setTimeout(resolve, 50))
    await quick.read(LINK, FILE.id)
    expect(ops().filter((op) => op === "start")).toHaveLength(2)
    quick.close()
  })

  it("asks one thing at a time", async () => {
    await Promise.all([reader.list(LINK), reader.read(LINK, FILE.id)])
    expect(ops()).toEqual(["start", "open", "list", "read"])
  })

  it.each([
    ["a word it knows", '{"ok":false,"code":"link_refused"}', "link_refused"],
    ["one it does not", '{"ok":false,"code":"<b>"}', "reader_failed"],
    ["no word", '{"ok":false}', "reader_failed"],
    ["text", "hello", "reader_failed"],
    ["a bare value", "3", "reader_failed"],
    ["two lines", '{"ok":true}\n{"ok":true}', "reader_failed"],
    ["an exit", "(exit)", "reader_failed"],
    ["a reply without end", "(flood)", "too_large"],
  ])("fails with a word on %s", async (_name, line, code) => {
    fake.answer("open", line)
    expect(await failure(reader.list(LINK))).toBe(code)
  })

  it("refuses a listing or content of another shape", async () => {
    fake.answer("read", '{"ok":true,"data":3}')
    expect(await failure(reader.read(LINK, FILE.id))).toBe("reader_failed")
    fake.answer("list", '{"ok":true,"files":[{"id":"../x"}]}')
    expect(await failure(reader.list(LINK))).toBe("reader_failed")
  })

  it("keeps the folder open after a file it could not read", async () => {
    await reader.list(LINK)
    fake.answer("read", '{"ok":false,"code":"unreadable"}')
    expect(await failure(reader.read(LINK, FILE.id))).toBe("unreadable")
    fake.answer("read", '{"ok":true,"data":""}')
    expect(await reader.read(LINK, FILE.id)).toBe("")
    expect(ops().filter((op) => op === "start")).toHaveLength(1)
  })

  it("names a storage host that did not answer, and nothing else in its place", async () => {
    const hosts: string[] = []
    const watched = createDriveReader({
      command: fake.command,
      onUnreachable: (host) => hosts.push(host),
    })
    for (const host of ["block-1.storage.proton.me", "x y.proton.me", 3]) {
      fake.answer(
        "read",
        JSON.stringify({ ok: false, code: "unreachable", host })
      )
      expect(await failure(watched.read(LINK, FILE.id))).toBe("unreachable")
    }
    expect(hosts).toEqual(["block-1.storage.proton.me"])
    watched.close()
  })

  it("is stopped when it does not answer in time, or cannot start", async () => {
    fake.answer("open", "(hang)")
    const quick = createDriveReader({ command: fake.command, timeoutMs: 300 })
    expect(await failure(quick.list(LINK))).toBe("timeout")
    const none = createDriveReader({
      command: { command: "/nonexistent/node", args: [], cwd: "/" },
    })
    expect(await failure(none.list(LINK))).toBe("reader_failed")
  })
})

describe("the command it runs", () => {
  it("may read its own files and packages, and nothing else", () => {
    const { command, args, cwd } = readerCommand("/app")
    expect(command).toBe(process.execPath)
    expect(args).toContain("--permission")
    const allowed = args.filter((arg) => arg.startsWith("--allow-"))
    expect(allowed).toHaveLength(3)
    for (const arg of allowed)
      expect(arg).toMatch(
        /^--allow-fs-read=.*(node_modules|proton-drive|proton-crypto)[\\/]$/
      )
    expect(cwd).toMatch(/proton-drive$/)
  })

  it("starts for real under those limits, and refuses what is not a link", async () => {
    const real = createDriveReader()
    expect(await failure(real.list({ token: "not a token", key: "x" }))).toBe(
      "bad_link"
    )
  }, 30_000)
})
