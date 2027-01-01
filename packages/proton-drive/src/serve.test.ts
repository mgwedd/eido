import { PassThrough } from "node:stream"
import { text } from "node:stream/consumers"
import { describe, expect, it } from "vitest"
import { fakeDrive, LINK } from "./fake-drive.test-support.ts"
import { serve } from "./serve.ts"

/** Sends the lines and returns the replies, one for each. */
async function talk(lines: unknown[], fetching: typeof fetch) {
  const input = new PassThrough()
  const output = new PassThrough()
  const done = serve(input, output, { fetch: fetching })
  for (const line of lines)
    input.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`)
  input.end()
  await done
  output.end()
  return (await text(output))
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
}

describe("the reader's process", () => {
  it("opens, lists and reads one folder, one reply a request", async () => {
    const drive = await fakeDrive({
      root: { name: "Shared", folder: [{ name: "a.txt", content: "hello" }] },
    })
    const id = drive.id("a.txt")
    const replies = await talk(
      [
        { op: "open", url: LINK },
        { op: "list" },
        { op: "read", id },
        { op: "read", id: "volume-1~other" },
        { op: "open", url: LINK },
      ],
      drive.fetch
    )
    expect(replies).toMatchObject([
      { ok: true, name: "Shared" },
      { ok: true, files: [{ id, name: "a.txt" }], unreadable: 0 },
      { ok: true, data: Buffer.from("hello").toString("base64") },
      { ok: false, code: "not_listed" },
      { ok: false, code: "not_a_read" },
    ])
  })

  it("opens a folder with the password the owner put on its link", async () => {
    const drive = await fakeDrive({
      root: { name: "Shared", folder: [] },
      password: "own words",
    })
    expect(
      await talk(
        [{ op: "open", url: LINK, password: "own words" }],
        drive.fetch
      )
    ).toEqual([{ ok: true, name: "Shared" }])
  })

  it("answers a bad request in a word, and goes on", async () => {
    const drive = await fakeDrive({ root: { name: "Shared", folder: [] } })
    expect(
      await talk(
        ["not json", "[]", { op: "list" }, { op: "write", id: "x" }],
        drive.fetch
      )
    ).toEqual([
      { ok: false, code: "bad_link" },
      { ok: false, code: "bad_link" },
      { ok: false, code: "not_a_read" },
      { ok: false, code: "not_a_read" },
    ])
    expect(drive.requests).toEqual([])
  })

  it("names the storage host that did not answer", async () => {
    const drive = await fakeDrive({
      root: { name: "Shared", folder: [{ name: "a.txt", content: "hello" }] },
    })
    drive.intercept((request) => {
      if (request.url.includes("storage.")) throw new TypeError("fetch failed")
      return undefined
    })
    const replies = await talk(
      [
        { op: "open", url: LINK },
        { op: "list" },
        { op: "read", id: drive.id("a.txt") },
      ],
      drive.fetch
    )
    expect(replies[2]).toEqual({
      ok: false,
      code: "unreachable",
      host: "storage.example.proton.me",
    })
  }, 60_000)

  it("never repeats an error it does not know", async () => {
    const replies = await talk([{ op: "open", url: LINK }], () =>
      Promise.reject(new Error("a private name"))
    )
    expect(JSON.stringify(replies)).not.toContain("private")
    expect(replies).toMatchObject([{ ok: false }])
  })
})
