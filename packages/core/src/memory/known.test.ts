import { expect, test } from "vitest"
import { stillKnown } from "./known"

const used = [{ id: "m1", text: "Keep my mails short" }]

test.each<[string, { id: string; text: string }[], boolean]>([
  ["as it was, beside a new one", [{ id: "m2", text: "New" }, ...used], true],
  ["deleted", [{ id: "m2", text: "Keep my mails short" }], false],
  ["changed", [{ id: "m1", text: "Keep my mails long" }], false],
])("a memory that is %s", (_, memories, known) => {
  expect(stillKnown(used, { memories })).toBe(known)
})
