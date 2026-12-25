import { describe, expect, it } from "vitest"
import { repeatsMaterial } from "./verbatim"

const MAIL =
  "Hi Avery, lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua."

describe("repeatsMaterial", () => {
  it("finds twelve consecutive words of the material in the answer", () => {
    expect(
      repeatsMaterial(
        "The mail says: ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt.",
        MAIL
      )
    ).toBe(true)
  })

  it("passes eleven consecutive words", () => {
    expect(
      repeatsMaterial(
        "It says ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor, then more.",
        MAIL
      )
    ).toBe(false)
  })

  it("reads through case, punctuation, line breaks and fullwidth letters", () => {
    expect(
      repeatsMaterial(
        "LOREM\nipsum -- DOLOR; sit (amet) consectetur adipiscing ｅｌｉｔ sed do eiusmod tempor",
        MAIL
      )
    ).toBe(true)
  })

  it("passes an answer that shares words but not a run of them", () => {
    expect(
      repeatsMaterial(
        "Avery asked about tempor and labore; dolor and magna came up, and sit and amet too, with elit.",
        MAIL
      )
    ).toBe(false)
  })

  it("does not join the end of one stretch of material to the start of another in the answer", () => {
    expect(
      repeatsMaterial(
        "dolore magna aliqua hi avery lorem ipsum dolor sit amet consectetur adipiscing",
        "dolore magna aliqua.\n\nUnrelated text.\n\nHi Avery, lorem ipsum dolor sit amet, consectetur adipiscing"
      )
    ).toBe(false)
  })
})
