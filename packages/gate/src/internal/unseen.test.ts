import { describe, expect, it } from "vitest"
import { markUnseen } from "./unseen"

describe("markUnseen", () => {
  it.each([
    ["a direction change", "invoice\u202Efdp.exe", "invoice\uFFFDfdp.exe"],
    ["a zero-width space", "pay\u200Bpal", "pay\uFFFDpal"],
    ["a joiner between Latin letters", "pay\u200Dpal", "pay\uFFFDpal"],
    ["a tag character", "ok\u{E0041}", "ok\uFFFD"],
    ["a line break", "one\ntwo", "one\uFFFDtwo"],
    ["a filler", "a\u3164b", "a\uFFFDb"],
    [
      "emoji as they are",
      "\u{1F469}\u200D\u{1F527} \u2764\uFE0F 1\uFE0F\u20E3",
      "\u{1F469}\u200D\u{1F527} \u2764\uFE0F 1\uFE0F\u20E3",
    ],
    [
      "a joiner Persian needs",
      "\u0645\u06CC\u200C\u062E\u0648",
      "\u0645\u06CC\u200C\u062E\u0648",
    ],
  ])("%s", (_what, text, marked) => {
    expect(markUnseen(text)).toBe(marked)
  })
})
