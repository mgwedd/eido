import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { readerCommand } from "./reader"

export const FILE = {
  id: "volume-1~node-1",
  revision: "volume-1~node-1~rev-1",
  name: "notes.md",
  path: ["Trips"],
  mediaType: "text/markdown",
  size: 5,
  modifiedAt: "2026-12-01T10:00:00.000Z",
}

export type FakeReader = {
  command: ReturnType<typeof readerCommand>
  /** Every request so far, across processes; a new process is logged as `start`. */
  requests: () => Record<string, unknown>[]
  /** What the process prints for an operation, in place of its own answer. */
  answer: (op: "open" | "list" | "read", line: string) => void
  cleanup: () => void
}

/** A script that speaks the reader's protocol: `packages/proton-drive/src/serve.ts`. */
export function fakeReader(): FakeReader {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "eido-drive-")))
  const log = join(dir, "requests.jsonl")
  const answers = join(dir, "answers.json")
  const script = join(dir, "reader.cjs")
  const listing = { ok: true, files: [FILE], unreadable: 0, truncated: false }
  writeFileSync(
    script,
    `const fs = require("node:fs")
const note = (value) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + "\\n")
note({ op: "start", env: Object.keys(process.env) })
process.stderr.write("a secret printed as an error")
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line)
  note(request)
  const set = JSON.parse(fs.readFileSync(${JSON.stringify(answers)}, "utf8"))[request.op]
  if (set === "(exit)") process.exit(1)
  if (set === "(hang)") return
  if (set === "(flood)") { process.stdout.write("x".repeat(13 * 1024 * 1024)); return }
  if (set !== undefined) { process.stdout.write(set + "\\n"); return }
  const own = {
    open: { ok: true, name: "Shared" },
    list: ${JSON.stringify(listing)},
    read: { ok: true, data: Buffer.from("hello").toString("base64") },
  }
  process.stdout.write(JSON.stringify(own[request.op]) + "\\n")
})
`
  )
  const set: Record<string, string> = {}
  writeFileSync(answers, "{}")
  return {
    command: { command: process.execPath, args: [script], cwd: dir },
    requests: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [],
    answer: (op, line) => {
      set[op] = line
      writeFileSync(answers, JSON.stringify(set))
    },
    // Windows keeps the folder until the ended process has let go of it.
    cleanup: () =>
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 50,
      }),
  }
}
