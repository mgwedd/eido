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

test("a long list of links is read quickly", () => {
  const links = "https://photos.example.org/a1b2c3d4e5f6a7b8 ".repeat(1000)
  const started = performance.now()
  expect(holdsOneTimeCode(links)).toBe(false)
  expect(performance.now() - started).toBeLessThan(2000)
})

test("a request to keep a number to oneself counts only near it", () => {
  const gap = "lorem ".repeat(14)
  expect(holdsOneTimeCode(`Do not share this. ${gap} See you 1930`)).toBe(false)
  expect(
    holdsOneTimeCode(`Do not share this. ${gap} 4829, never share it`)
  ).toBe(true)
})

test("a text of capitals is not taken for a code", () => {
  expect(holdsOneTimeCode("THE CODE IS BROKEN, CALL ME")).toBe(false)
  expect(holdsOneTimeCode("YOUR CODE: ABCDEF")).toBe(true)
})
