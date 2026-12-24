import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { parseRecord } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { diskLogFile } from "./log-file.ts"

let dir: string
let path: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-log-file-"))
  path = join(dir, "core.log")
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const failure = (code: string) =>
  Object.assign(new Error(`${code}: write`), { code })

/** The real writes, or `error` thrown after the first `written` characters while it is set. */
const faulty = () => {
  const disk: { error?: Error; written: number } = { written: 0 }
  return {
    disk,
    writes: {
      append: (to: string, text: string) => {
        appendFileSync(
          to,
          disk.error === undefined ? text : text.slice(0, disk.written)
        )
        if (disk.error !== undefined) throw disk.error
      },
      replace: (to: string, text: string) => {
        if (disk.error !== undefined) throw disk.error
        writeFileSync(to, text)
      },
    },
  }
}

describe("diskLogFile on a full disk", () => {
  it.each(["ENOSPC", "EDQUOT"])(
    "drops lines on %s and says once how many when writing works again",
    (code) => {
      const { disk, writes } = faulty()
      const file = diskLogFile(path, writes)
      file.append("one\n")
      disk.error = failure(code)
      disk.written = 2
      file.append("two\n")
      disk.written = 0
      file.append("three\n")
      delete disk.error
      file.append("four\n")
      file.append("five\n")
      const lines = readFileSync(path, "utf8").split("\n")
      expect(lines.filter((_line, i) => i !== 2)).toEqual([
        "one",
        "tw",
        "four",
        "five",
        "",
      ])
      expect(parseRecord(lines[2] ?? "")).toMatchObject({
        level: "warn",
        component: "supervisor",
        event: "log.lines_dropped",
        fields: { lines: 2, reason: "disk_full" },
      })
    }
  )

  it("keeps running when the trim to the retention window does not fit", () => {
    const { disk, writes } = faulty()
    const file = diskLogFile(path, writes)
    file.append("one\n")
    disk.error = failure("ENOSPC")
    file.replace("")
    expect(readFileSync(path, "utf8")).toBe("one\n")
  })

  it("still throws any other write error", () => {
    const { disk, writes } = faulty()
    const file = diskLogFile(path, writes)
    disk.error = failure("EACCES")
    expect(() => file.append("one\n")).toThrow("EACCES")
    expect(() => file.replace("")).toThrow("EACCES")
  })
})
