import { createInterface } from "node:readline"
import type { Readable, Writable } from "node:stream"
import { ReaderError, type ReaderFailure } from "./errors.ts"
import { openFolder, type FolderReader } from "./reader.ts"

// The process the gate talks to: one JSON request a line in, one JSON reply a line out, in order.
// The first request opens a folder, with the link and its password on standard input so that they
// are in no argument list and no environment. The process holds one folder and ends with its input.

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

type Reply = Record<string, unknown> &
  ({ ok: true } | { ok: false; code: ReaderFailure })

export async function serve(
  input: Readable,
  output: Writable,
  options: Parameters<typeof openFolder>[1] = {}
): Promise<void> {
  let folder: FolderReader | undefined

  async function answer(line: string): Promise<Reply> {
    let request: unknown
    try {
      request = JSON.parse(line)
    } catch {
      throw new ReaderError("bad_link")
    }
    if (!isRecord(request)) throw new ReaderError("bad_link")
    const { op, url, password, id } = request
    if (op === "open" && folder === undefined && typeof url === "string") {
      folder = await openFolder(
        {
          url,
          ...(typeof password === "string" ? { password } : {}),
        },
        options
      )
      return { ok: true, name: folder.name }
    }
    if (op === "list" && folder !== undefined)
      return { ok: true, ...(await folder.list()) }
    if (op === "read" && folder !== undefined && typeof id === "string")
      return {
        ok: true,
        data: Buffer.from(await folder.read(id)).toString("base64"),
      }
    throw new ReaderError("not_a_read")
  }

  for await (const line of createInterface({ input })) {
    let reply: Reply
    try {
      reply = await answer(line)
    } catch (error) {
      reply = {
        ok: false,
        code: error instanceof ReaderError ? error.code : "unreadable",
        ...(error instanceof ReaderError && error.host !== undefined
          ? { host: error.host }
          : {}),
      }
    }
    output.write(`${JSON.stringify(reply)}\n`)
  }
}
