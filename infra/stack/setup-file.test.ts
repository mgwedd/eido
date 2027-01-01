import { describe, expect, it } from "vitest"

import {
  addRecords,
  addRepaired,
  MAX_REPAIRED,
  readSetupFile,
} from "./setup-file.ts"
import { STACK, world } from "./test-support.ts"

const PATH = `${STACK}/setup.json`
const AT = "2026-01-01T00:00:00.000Z"
const record = (step: string, version = 1) => ({
  step,
  version,
  state: "done" as const,
  at: AT,
})

function setup(text?: string) {
  const w = world()
  const log: string[] = []
  if (text !== undefined) w.deps.files.write(PATH, text)
  return {
    w,
    log,
    deps: {
      ...w.deps,
      now: w.deps.clock.now,
      log: (line: string) => log.push(line),
    },
  }
}

describe("setup.json", () => {
  it("is empty before anything was written, and reading it writes nothing", () => {
    const { w, deps } = setup()
    expect(readSetupFile(deps)).toEqual({ records: [], repaired: [] })
    expect(addRecords(deps, [])).toEqual({ records: [], repaired: [] })
    expect(w.files.has(PATH)).toBe(false)
  })

  it("keeps one record for a step, the newest, and is private to the owner", () => {
    const { w, deps } = setup()
    addRecords(deps, [record("mac/file-vault"), record("vault/create")])
    addRecords(deps, [record("mac/file-vault", 2)])
    expect(readSetupFile(deps).records).toEqual([
      record("vault/create"),
      record("mac/file-vault", 2),
    ])
    expect(w.dirs).toContain(STACK)
    expect(w.stats.get(PATH)?.mode).toBe(0o100600)
  })

  it("keeps the last twenty repairs beside the records", async () => {
    const { w, deps } = setup()
    addRecords(deps, [record("vault/create")])
    for (let i = 0; i < MAX_REPAIRED + 1; i++) {
      await w.deps.clock.sleep(1000)
      addRepaired(deps, "start-core")
    }
    const { records, repaired } = readSetupFile(deps)
    expect(records).toEqual([record("vault/create")])
    expect(repaired).toHaveLength(MAX_REPAIRED)
    expect(repaired[0]?.at).toBe("1970-01-01T00:00:02.000Z")
  })

  it.each([
    ["cut short", '{"records":['],
    ["not an object", "null"],
    ["of another shape", '{"records":[{"step":1}],"repaired":[]}'],
    [
      "of a repair eido does not have",
      '{"records":[],"repaired":[{"repair":"x","at":"2026-01-01T00:00:00.000Z"}]}',
    ],
  ])("sets a file that is %s aside and goes on", (_name, text) => {
    const { w, deps, log } = setup(text)
    expect(readSetupFile(deps)).toEqual({ records: [], repaired: [] })
    expect(w.files.has(PATH)).toBe(false)
    expect(w.files.get(`${PATH}.damaged-0`)).toBe(text)
    expect(log).toEqual([
      `setup: ${PATH} could not be read; it was moved to ${PATH}.damaged-0`,
    ])
    addRecords(deps, [record("vault/create")])
    expect(readSetupFile(deps).records).toHaveLength(1)
  })

  it("does not follow a link put in its place", () => {
    const { w, deps } = setup('{"records":[],"repaired":[]}')
    w.stats.set(PATH, { isFile: false, mode: 0o120777, size: 1 })
    expect(readSetupFile(deps).records).toEqual([])
    expect(w.files.has(PATH)).toBe(false)
  })
})
