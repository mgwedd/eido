import { existsSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { FEATURES, stepNotes } from "@eido/schemas"

import {
  describe as describeVersion,
  detailOf,
  macSteps,
  MODEL_FILES,
  newsBetween,
  nodeNeeded,
  parseSteps,
} from "./notes.ts"
import { DATABASES } from "./databases.ts"
import { NEW, OLD } from "./test-support.ts"

const REPO = join(import.meta.dirname, "..", "..")
const MAC = { platform: "darwin", plane: "single" }

describe("commit subjects as plain words", () => {
  it.each([
    ["feat(gate,web): let Claude ask (#1459)", "Let Claude ask"],
    ["fix!: stop it (#1) (#22)", "Stop it"],
    ["fix(infra)!:tidy", "Tidy"],
    ["Merge what (#3) was left", "Merge what (#3) was left"],
    ["docs:\u202e nothing\u0007 odd", "Nothing odd"],
    ["fix: a\u3164b\u2800c\u034fd", "A b c d"],
    ["fix: ", ""],
  ])("%j reads %j", (subject, text) => expect(detailOf(subject)).toBe(text))

  it("cuts a long one between characters", () => {
    expect([...detailOf(`fix: ${"é😀".repeat(200)}`)]).toHaveLength(200)
  })
})

describe("what the owner will be asked afterwards", () => {
  const note = (step: string, version = 1, only = {}) => ({
    step,
    version,
    title: `Do ${step}`,
    only,
  })
  const done = (step: string, version = 1, state = "done") => ({
    step,
    version,
    state,
  })
  it("is a step they did that changed, and a new one of a feature they use", () => {
    expect(
      macSteps({
        target: [
          note("mail/sign-in", 2),
          note("mail/folders"),
          note("mail/known"),
          note("money/connect"),
          note("texts/skipped", 2),
          note("texts/new"),
          note("mail/split", 1, { plane: "split" }),
          note("mail/mac", 1, { platform: "darwin" }),
          { ...note("mail/extra"), optional: true },
        ],
        known: [
          note("mail/sign-in"),
          note("mail/known"),
          note("texts/skipped"),
        ],
        done: [done("mail/sign-in"), done("texts/skipped", 1, "skipped")],
        install: MAC,
      })
    ).toEqual(["Do mail/sign-in", "Do mail/folders", "Do mail/mac"])
  })

  it("is read from the file the repo generates, and a broken one says nothing", () => {
    const notes = stepNotes(FEATURES)
    expect(notes.length).toBeGreaterThan(0)
    expect(
      parseSteps(JSON.stringify(notes)).map(({ step, version, title }) => ({
        step,
        version,
        title,
      }))
    ).toEqual(
      notes.map(({ step, version, title }) => ({ step, version, title }))
    )
    expect(
      parseSteps(
        JSON.stringify([
          note("a/b", 1, { platform: "darwin", plane: "single" }),
          { ...note("a/d"), optional: true },
          7,
          { step: "a/c", version: "1", title: "x" },
          { step: "a/c", version: 1, title: "\u0007" },
        ])
      )
    ).toEqual([
      note("a/b", 1, { platform: "darwin", plane: "single" }),
      { ...note("a/d"), optional: true, only: {} },
    ])
    for (const text of [undefined, "{", "{}"])
      expect(parseSteps(text)).toEqual([])
  })
})

/** Two versions of a repository, as the files each has. */
const sourceOf = (files: Record<string, Record<string, string>>) => ({
  names: (commit: string, dir: string) =>
    Promise.resolve(
      Object.keys(files[commit] ?? {})
        .filter((name) => name.startsWith(`${dir}/`))
        .map((name) => name.slice(dir.length + 1))
    ),
  file: (commit: string, path: string, max: number) => {
    const text = files[commit]?.[path]
    return Promise.resolve(
      text === undefined || text.length > max ? undefined : text
    )
  },
  subjects: () =>
    Promise.resolve(
      Array.from({ length: 205 }, (_, i) => `fix: change ${String(i)}`)
    ),
  differs: (from: string, to: string, paths: readonly string[]) =>
    Promise.resolve(paths.some((p) => files[from]?.[p] !== files[to]?.[p])),
})
const news = (title: string) =>
  JSON.stringify({ title, text: "Words.", kind: "new" })

describe("what a version brings", () => {
  const source = sourceOf({
    [OLD]: { "whats-new/a.json": news("Old") },
    [NEW]: {
      "whats-new/a.json": news("Old"),
      "whats-new/2026-12-24-80-b.json": news("Older"),
      "whats-new/2026-12-25-20-a.json": news("Second\u202e"),
      "whats-new/2026-12-25-10-b.json": news("First"),
      "whats-new/d.json": '{"title":"No text"}',
      "whats-new/e.json": "{",
      "whats-new/f.json": news("x".repeat(9_000)),
      "whats-new/G.txt": news("Not one"),
      "whats-new/steps.json": JSON.stringify(stepNotes(FEATURES)),
      "package.json": '{"engines":{"node":">=26"}}',
      [DATABASES[0]?.migrations[0] ?? ""]: "a new migration",
    },
  })

  it("shows only news the running version does not have, checked, newest day first and then by number", async () => {
    expect((await newsBetween(source, OLD, NEW)).map((n) => n.title)).toEqual([
      "First",
      "Second",
      "Older",
    ])
    expect(await newsBetween(source, NEW, OLD)).toEqual([])
  })

  it("is described from its files alone", async () => {
    const found = await describeVersion(source, OLD, NEW, {
      done: [],
      install: MAC,
    })
    expect(found).toMatchObject({
      from: OLD,
      commit: NEW,
      more: 5,
      databaseChanges: true,
      macSteps: [],
      node: ">=26",
    })
    expect(found.details).toHaveLength(200)
    expect(found.details[0]).toBe("Change 0")
    const same = await describeVersion(source, OLD, OLD, {
      done: [],
      install: MAC,
    })
    expect(same.databaseChanges).toBe(false)
    expect(same).not.toHaveProperty("node")
  })

  it("looks at files that are really there", () => {
    for (const file of [
      ...DATABASES.flatMap(({ migrations }) => migrations),
      ...MODEL_FILES,
    ])
      expect(existsSync(join(REPO, file)), file).toBe(true)
  })

  it("reads the Node it needs, or nothing", () => {
    expect(nodeNeeded('{"engines":{"node":">=24"}}')).toBe(">=24")
    for (const text of [undefined, "{", "[]", '{"engines":{"node":24}}'])
      expect(nodeNeeded(text)).toBeUndefined()
  })
})
