import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  CODE_SPANS_FILE,
  maskedSpans,
  writeMaskingSpans,
} from "./masking-spans"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-masking-spans-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const pieces = (text: string, names: string[] = []) =>
  (maskedSpans([text], names, {})[0] ?? []).map((span) => [
    span.label,
    text.slice(span.start, span.end),
  ])

describe("maskedSpans", () => {
  it("gives the offsets of what was masked, in the text as it was", () => {
    expect(
      pieces("Rose, write to a@example.invalid today: Rose is at 14 Elm Road", [
        "Rose",
      ])
    ).toEqual([
      ["PERSON", "Rose"],
      ["EMAIL", "a@example.invalid"],
      ["PERSON", "Rose"],
      ["ADDRESS", "14 Elm Road"],
    ])
  })

  it("is not fooled by text that looks like a label", () => {
    const text = "PERSON_ABCDEF has 48213377"
    expect(maskedSpans([text], [], {})[0]).toEqual([
      { start: 18, end: 26, label: "NUMBER" },
    ])
  })

  it("tells two labels with nothing between them apart", () => {
    expect(pieces("a@example.invalid(555) 010-0100")).toEqual([
      ["EMAIL", "a@example.invalid"],
      ["PHONE", "(555) 010-0100"],
    ])
  })

  it("keeps the texts apart", () => {
    expect(maskedSpans(["none", "Rose"], ["Rose"], {})).toEqual([
      [],
      [{ start: 0, end: 4, label: "PERSON" }],
    ])
  })
})

describe("writeMaskingSpans", () => {
  const item = {
    id: "one",
    names: ["Rose Abara"],
    fields: { from: "Rose Abara", subject: "Hello" },
    text: "Call +1 202 555 0147 or 202-555-0163.",
  }
  const casesFile = (value: unknown) => {
    const path = join(dir, "cases.json")
    writeFileSync(path, JSON.stringify(value))
    return path
  }

  it("writes the spans by case and part, with the shipped patterns and the file's hash", () => {
    const cases = casesFile({ cases: [item] })
    const file = writeMaskingSpans(["--", "--cases", cases, "--out", dir], {})
    expect(file).toBe(join(dir, CODE_SPANS_FILE))
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      cases: createHash("sha256").update(readFileSync(cases)).digest("hex"),
      hide: [],
      spans: {
        one: [
          { part: "from", start: 0, end: 10, label: "PERSON" },
          { part: "text", start: 5, end: 20, label: "PHONE" },
          { part: "text", start: 24, end: 36, label: "PHONE" },
        ],
      },
    })
  })

  it("reads the paths from the environment, and a flag wins", () => {
    const env = {
      EIDO_EVAL_CONTENT_CASES: casesFile({ cases: [item] }),
      EIDO_EVAL_OUT: join(dir, "env"),
    }
    expect(writeMaskingSpans([], env)).toBe(join(dir, "env", CODE_SPANS_FILE))
    expect(writeMaskingSpans(["--out", join(dir, "flag")], env)).toBe(
      join(dir, "flag", CODE_SPANS_FILE)
    )
  })

  it("leaves amounts and dates out until --hide names them", () => {
    const text = "Paid $12.50 on 3 June."
    const cases = casesFile({ cases: [{ ...item, fields: {}, text }] })
    const run = (...hide: string[]) => {
      const file = writeMaskingSpans(
        ["--cases", cases, "--out", dir, ...hide],
        {}
      )
      const value: unknown = JSON.parse(readFileSync(file, "utf8"))
      return Reflect.get(Object(value), "spans") as unknown
    }
    const amount = { part: "text", start: 5, end: 11, label: "AMOUNT" }
    const date = { part: "text", start: 15, end: 21, label: "DATE" }
    expect(run()).toEqual({ one: [] })
    expect(run("--hide", "amounts")).toEqual({ one: [amount] })
    expect(run("--hide", "dates")).toEqual({ one: [date] })
    expect(run("--hide", "amounts,dates")).toEqual({ one: [amount, date] })
    expect(() => run("--hide", "names")).toThrow("amounts and dates")
  })

  it.each([
    ["no list of cases", {}, "expected { cases: [...] }"],
    ["a case that is no object", { cases: [1] }, "expected an object"],
    ["no text", { cases: [{ ...item, text: 1 }] }, "fields and a text"],
    ["a name that is no string", { cases: [{ ...item, names: [1] }] }, "names"],
    [
      "a field that is no string",
      { cases: [{ ...item, fields: { a: 1 } }] },
      "fields.a",
    ],
  ])("refuses %s", (_what, value, message) => {
    expect(() =>
      writeMaskingSpans(["--cases", casesFile(value), "--out", dir], {})
    ).toThrow(message)
  })

  it("refuses an unknown flag and a flag without a value", () => {
    expect(() => writeMaskingSpans(["--seed", "1"], {})).toThrow(
      "unknown argument --seed"
    )
    expect(() => writeMaskingSpans(["--out"], {})).toThrow(
      "--out requires a value"
    )
  })
})
