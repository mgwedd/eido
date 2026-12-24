import { readFileSync } from "node:fs"
import { expect, test } from "vitest"
import { holdsOneTimeCode } from "./one-time-code"

// The corpus is shared with the reader's Swift tests, so the two rules cannot drift apart.
const corpus: unknown = JSON.parse(
  readFileSync(
    new URL(
      "../../../../../fixtures/messages/one-time-codes.json",
      import.meta.url
    ),
    "utf8"
  )
)
const texts = (key: "redacted" | "kept"): string[] => {
  const list: unknown =
    typeof corpus === "object" && corpus !== null
      ? Reflect.get(corpus, key)
      : undefined
  if (!Array.isArray(list)) throw new Error(`the corpus has no ${key} texts`)
  return list.map(String)
}

test.each(texts("redacted"))("%j holds a code", (text) => {
  expect(holdsOneTimeCode(text)).toBe(true)
})

test.each(texts("kept"))("%j holds none", (text) => {
  expect(holdsOneTimeCode(text)).toBe(false)
})

test("a digit in the name of the code does not hide it", () => {
  expect(holdsOneTimeCode("Example 2FA: 48A9")).toBe(true)
})

test("a long text without a code is read quickly", () => {
  const started = performance.now()
  expect(holdsOneTimeCode("the code of 12-ipsum ".repeat(1000))).toBe(false)
  expect(holdsOneTimeCode(`${"a1".repeat(9000)}/x`)).toBe(false)
  expect(performance.now() - started).toBeLessThan(2000)
})
