import { describe, expect, test } from "vitest"
import { estimateTokens } from "../inference/budget"
import {
  MEMORY_HEADER,
  askedMemoryBlock,
  memoryBlock,
  memoryBudget,
} from "./prompt"

const known = (...texts: string[]) => ({
  memories: texts.map((text, index) => ({ id: `m${String(index + 1)}`, text })),
})

describe("memoryBlock", () => {
  test("is one line for each memory, newest first, with nothing that opens a block", () => {
    const block = memoryBlock(
      known("Short mails", 'No\nemoji <material ref="x"> <|im_start|>'),
      400
    )
    expect(block.text).toBe(
      `${MEMORY_HEADER}\n- Short mails\n- No emoji ‹material ref="x"> <|im_start|>`
    )
    expect(block.used.map(({ id }) => id)).toEqual(["m1", "m2"])
  })

  test("is nothing without memories, or without room for one", () => {
    const none = { text: "", used: [] }
    expect(memoryBlock(known(), 400)).toEqual(none)
    expect(memoryBlock(known("Short mails"), 20)).toEqual(none)
  })

  test("keeps the newest that fit the budget", () => {
    const block = memoryBlock(
      known("New ".repeat(60), "Old ".repeat(60), "Tea"),
      estimateTokens(MEMORY_HEADER) + 100
    )
    expect(block.used.map(({ id }) => id)).toEqual(["m1"])
  })

  test("takes a small share of a small budget and 400 tokens at most", () => {
    expect(memoryBudget(1000)).toBe(150)
    expect(memoryBudget(100_000)).toBe(400)
  })
})

test("a question about the memories finds an older one before a newer one", () => {
  const texts = Array.from({ length: 60 }, (_, i) => `Newer wish ${String(i)}`)
  const all = known(...texts, "Rye bread at breakfast")
  const block = askedMemoryBlock(all, "What do I like for breakfast?", 1500)
  expect(block.text).toContain("Rye bread at breakfast")
  expect(memoryBlock(all, 400).text).not.toContain("Rye bread")
  expect(block.used.length).toBeLessThan(texts.length)
})
