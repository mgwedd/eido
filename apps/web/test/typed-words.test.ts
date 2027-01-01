import { describe, expect, test } from "vitest"
import {
  NO_WORDS,
  nextWords,
  openBox,
  type BoxWords,
  type Words,
} from "../lib/typed-words"

type Step = [inputType: string | undefined, text: string] | Words

/** The box after these changes, from an empty one unless `from` says otherwise. */
const after = (steps: readonly Step[], from: Words = NO_WORDS): BoxWords =>
  steps.reduce<BoxWords>(
    (box, step) =>
      nextWords(
        box,
        "typed" in step
          ? { by: "app", words: step }
          : { by: "input", inputType: step[0], text: step[1] }
      ),
    openBox(from)
  )

describe("a change to typed words", () => {
  test.each([
    "insertText",
    "insertCompositionText",
    "insertFromComposition",
    "insertLineBreak",
    "insertParagraph",
    "insertReplacementText",
    "deleteContentBackward",
    "deleteByCut",
    "deleteCompositionText",
    "historyUndo",
    "historyRedo",
  ])("%s keeps them typed", (inputType) => {
    expect(
      after([
        ["insertText", "I like"],
        [inputType, "I like tea"],
      ]).typed
    ).toBe(true)
  })

  test.each([
    "insertFromPaste",
    "insertFromPasteAsQuotation",
    "insertFromDrop",
    "insertFromYank",
    "insertTranspose",
    "insertLink",
    "somethingNew",
    "",
    undefined,
  ])("%s does not", (inputType) => {
    expect(
      after([
        ["insertText", "I like"],
        [inputType, "I like tea"],
      ]).typed
    ).toBe(false)
  })
})

test("typing around other words does not make them typed; an empty box starts over", () => {
  const pasted: Step[] = [
    ["insertFromPaste", "tea"],
    ["insertText", "I like tea"],
    ["deleteContentBackward", "I like te"],
  ]
  expect(after(pasted).typed).toBe(false)
  expect(
    after([...pasted, ["deleteContentBackward", ""], ["insertText", "I"]]).typed
  ).toBe(true)
})

test.each(["historyUndo", "historyRedo"])(
  "%s may bring other words back, also long after they were deleted",
  (inputType) => {
    expect(
      after([
        ["insertFromPaste", "tea"],
        ["deleteByCut", ""],
        ["insertText", "I like jam"],
        [inputType, "tea"],
      ]).typed
    ).toBe(false)
  }
)

test("words the app puts there are what the app says they are", () => {
  expect(after([{ text: "Why?", typed: false }]).typed).toBe(false)
  expect(
    after([{ text: "Why?", typed: true }, ["insertText", "Why? "]]).typed
  ).toBe(true)
  expect(
    after([{ text: "Why?", typed: false }, NO_WORDS, ["historyUndo", "Why?"]])
      .typed
  ).toBe(false)
})

test("a box that opens with other words is not typed, and one that opens empty is", () => {
  expect(
    after([["insertText", "teas"]], { text: "tea", typed: false }).typed
  ).toBe(false)
  expect(openBox({ text: "", typed: false })).toEqual({
    text: "",
    typed: true,
    onlyTyped: true,
  })
})
