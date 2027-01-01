import { expect, test, vi } from "vitest"
import { htmlToText } from "./html-text"

vi.mock("html-to-text", () => ({
  compile: () => () => {
    throw new TypeError("the converter failed")
  },
}))

test("markup that the converter fails on keeps its text, in order, without what is hidden", () => {
  expect(
    htmlToText(
      "<p>Amount due <b>$84.20</b></p><p hidden>hidden</p><p>by Friday</p>"
    )
  ).toBe("Amount due $84.20 by Friday")
})
