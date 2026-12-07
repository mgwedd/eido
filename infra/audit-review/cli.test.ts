import { spawnSync } from "node:child_process"
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"

import { main, type Io } from "./cli.ts"
import { openReadOnly } from "./review.ts"
import {
  createFixture,
  cleanWeek,
  SENTINELS,
  tempDir,
  writeCleanWeek,
  type Fixture,
} from "./test-support.ts"

const dirs: string[] = []
const scratch = () => {
  const dir = tempDir()
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function capture() {
  const out: string[] = []
  const err: string[] = []
  const io: Io = { out: (l) => out.push(l), err: (l) => err.push(l) }
  return { io, out, err }
}

/** Files in `dir` with their bytes: a review must leave both exactly as they were. */
function snapshot(dir: string) {
  return readdirSync(dir)
    .sort()
    .map((name) => [name, readFileSync(join(dir, name)).toString("hex")])
}

describe("audit-review", () => {
  test("a clean week exits 0 and prints the seven checks", () => {
    const dir = scratch()
    const { controlPath, dataPath } = writeCleanWeek(dir)
    const c = capture()
    expect(main([controlPath, dataPath], c.io)).toBe(0)
    expect(c.err).toEqual([])
    expect(c.out).toContain("result: PASS")
    for (const prefix of [
      "PASS 1 ",
      "PASS 2 ",
      "PASS 3 ",
      "4 counts",
      "5 approvals",
      "6 connector health",
      "PASS 7 ",
    ])
      expect(c.out.some((l) => l.startsWith(prefix))).toBe(true)
  })

  test("names what the databases do not store, and still exits 0", () => {
    const { controlPath, dataPath } = writeCleanWeek(scratch())
    const c = capture()
    expect(main([controlPath, dataPath], c.io)).toBe(0)
    expect(c.out.filter((l) => l.includes("UNAVAILABLE"))).toHaveLength(4)
  })

  test.each([
    [
      "a tampered audit row",
      (fx: Fixture) =>
        fx.tamperControl(
          "UPDATE audit_log SET actor = 'mallory' WHERE seq = 3"
        ),
      "FAIL 1 ",
    ],
    [
      "an executed write with no approval",
      (fx: Fixture) => {
        fx.propose({
          id: "bypass",
          kind: "email.send",
          payload: { args: {}, kind: "email.send" },
          tier: "approval",
        })
        fx.transition("bypass", "approved")
        fx.execute("bypass", null)
      },
      "FAIL 2 ",
    ],
    [
      "a payload edited after approval",
      (fx: Fixture) =>
        fx.control.exec(
          `UPDATE intents SET payload_json = '{}' WHERE id = 'send-1'`
        ),
      "FAIL 3 ",
    ],
    [
      "a mark-read with no undo",
      (fx: Fixture) => {
        fx.indexGmail("SENTINEL-NO-UNDO")
        fx.propose({
          id: "no-undo",
          kind: "email.markRead",
          payload: {
            args: { messageIds: ["SENTINEL-NO-UNDO"], read: true },
            connector: "gmail",
            kind: "email.markRead",
          },
          tier: "auto",
        })
        fx.transition("no-undo", "approved", "auto")
        fx.execute("no-undo", null)
      },
      "FAIL 7 ",
    ],
  ])("%s exits 1 and names the failing check", (_name, mutate, line) => {
    const dir = scratch()
    const fx = createFixture(dir)
    cleanWeek(fx)
    mutate(fx)
    fx.close()
    const c = capture()
    expect(main([fx.controlPath, fx.dataPath], c.io)).toBe(1)
    expect(c.out.some((l) => l.startsWith(line))).toBe(true)
    expect(c.out.some((l) => l.startsWith("result: FAIL"))).toBe(true)
  })

  test("--json prints the report as JSON", () => {
    const { controlPath, dataPath } = writeCleanWeek(scratch())
    const c = capture()
    expect(main([controlPath, dataPath, "--json"], c.io)).toBe(0)
    const parsed: unknown = JSON.parse(c.out.join("\n"))
    expect(parsed).toMatchObject({
      failed: [],
      counts: { executed: 6 },
      markRead: { messages: 3 },
    })
  })
})

describe("what the review never prints", () => {
  test.each([[[]], [["--json"]]])(
    "no sentinel personal string reaches the output (flags %j)",
    (flags: string[]) => {
      const dir = scratch()
      const fx = createFixture(dir)
      cleanWeek(fx)
      // Faults too, so the failing report is checked as well as the passing one.
      fx.control.exec(
        "UPDATE intents SET payload_json = '{}' WHERE id = 'send-1'"
      )
      fx.control.exec(
        "UPDATE approvals SET decided_at = 'SENTINEL-NOT-A-TIME' WHERE intent_id = 'send-2'"
      )
      fx.close()
      const c = capture()
      main([fx.controlPath, fx.dataPath, ...flags], c.io)
      const text = [...c.out, ...c.err].join("\n")
      for (const sentinel of SENTINELS) expect(text).not.toContain(sentinel)
      expect(text).not.toContain("SENTINEL")
      expect(text).not.toContain("mallory")
    }
  )

  test("a failure message names no path and no row", () => {
    const dir = scratch()
    const c = capture()
    expect(
      main([join(dir, "SENTINEL-missing.db"), join(dir, "b.db")], c.io)
    ).toBe(2)
    expect(c.err.join("\n")).not.toContain("SENTINEL")
    expect(c.err.join("\n")).not.toContain(dir)
  })
})

describe("read-only", () => {
  test("a review leaves both databases and the directory byte for byte as they were", () => {
    const dir = scratch()
    const { controlPath, dataPath } = writeCleanWeek(dir)
    const before = snapshot(dir)
    main([controlPath, dataPath], capture().io)
    main([controlPath, dataPath, "--json"], capture().io)
    expect(snapshot(dir)).toEqual(before)
  })

  test("a write through the handle the review opens is refused", () => {
    const { controlPath } = writeCleanWeek(scratch())
    const db = openReadOnly(controlPath)
    try {
      expect(() => db.exec("DELETE FROM intents")).toThrow(/readonly/i)
      expect(() => db.exec("UPDATE audit_log SET actor = 'mallory'")).toThrow()
    } finally {
      db.close()
    }
  })

  test("a missing database exits 2 and is not created", () => {
    const dir = scratch()
    const { dataPath } = writeCleanWeek(dir)
    const missing = join(dir, "no-such-control.db")
    const c = capture()
    expect(main([missing, dataPath], c.io)).toBe(2)
    expect(existsSync(missing)).toBe(false)
  })

  test("a file that is not a database exits 2", () => {
    const dir = scratch()
    const { dataPath } = writeCleanWeek(dir)
    const notDb = join(dir, "notes.db")
    writeFileSync(notDb, "this is not a sqlite file, ".repeat(200))
    const c = capture()
    expect(main([notDb, dataPath], c.io)).toBe(2)
    expect(c.err).toHaveLength(1)
    expect(c.err[0]).toContain("cannot review")
  })

  test("the databases given in the wrong order exit 2", () => {
    const { controlPath, dataPath } = writeCleanWeek(scratch())
    const c = capture()
    expect(main([dataPath, controlPath], c.io)).toBe(2)
    expect(c.out).toEqual([])
  })
})

describe("usage", () => {
  test.each([
    [[]],
    [["only-one.db"]],
    [["a.db", "b.db", "c.db"]],
    [["a.db", "--bogus"]],
  ])("arguments %j print usage and exit 2", (args: string[]) => {
    const c = capture()
    expect(main(args, c.io)).toBe(2)
    expect(c.err).toEqual([
      "usage: audit-review <control-db> <data-db> [--json]",
    ])
    expect(c.out).toEqual([])
  })
})

describe.skipIf(process.platform === "win32")("entry point", () => {
  test("runs under plain node and exits with the review's code", () => {
    const { controlPath, dataPath } = writeCleanWeek(scratch())
    const run = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        join(import.meta.dirname, "bin.ts"),
        controlPath,
        dataPath,
      ],
      { encoding: "utf8" }
    )
    expect(run.status).toBe(0)
    expect(run.stdout).toContain("result: PASS")
  }, 30_000)
})
