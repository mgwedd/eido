import { describe, expect, it } from "vitest"
import { secretAsked } from "./answers"

describe("secretAsked", () => {
  it.each([
    [
      "the question alone, of a longer email",
      "Hello Ada.\nWe come on Friday. What is the gate code? The tulips are in.",
      "What is the gate code?",
    ],
    [
      "each question that asks for one",
      "Which PIN opens the shed? And the wifi password?",
      "Which PIN opens the shed?\nAnd the wifi password?",
    ],
    ["nothing where none is asked for", "Shall we meet on Tuesday?", ""],
  ])("gives %s", (_, email, asked) => {
    expect(secretAsked(email)).toBe(asked)
  })

  it("does not take a code that is no secret for one", () => {
    expect(secretAsked("What is your zip code?")).not.toMatch(/code/u)
  })

  it("reads no more than the start of a very long email", () => {
    const filler = "The beds are dug. ".repeat(2_000)
    expect(secretAsked(`What is the PIN? ${filler}`)).toBe("What is the PIN?")
    expect(secretAsked(`${filler}What is the PIN?`)).toBe("")
  })
})
