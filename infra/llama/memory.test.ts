import { describe, expect, it } from "vitest"

import { pairProblem } from "./memory.ts"

const GIB = 1024 ** 3
const gemma26b = { id: "gemma-4-26b-a4b", size: 14_439_363_584 }
const qwen = { id: "qwen3.6-35b-a3b", size: 22_134_528_992 }
const oss = { id: "gpt-oss-20b", size: 12_109_566_624 }
const e4b = { id: "gemma-4-e4b", size: 5_154_941_280 }

describe("pairProblem", () => {
  it.each([
    ["26B and E4B on 36 GB", gemma26b, e4b, 36, true],
    ["gpt-oss and E4B on 36 GB", oss, e4b, 36, true],
    ["Qwen and E4B on 36 GB", qwen, e4b, 36, false],
    ["26B and gpt-oss on 36 GB", gemma26b, oss, 36, false],
    ["26B and E4B on 32 GB", gemma26b, e4b, 32, false],
    ["gpt-oss and E4B on 32 GB", oss, e4b, 32, true],
    ["26B and E4B on 24 GB", gemma26b, e4b, 24, false],
    ["Qwen and E4B on 64 GB", qwen, e4b, 64, true],
  ])("%s", (_, main, small, memory, fits) => {
    expect(pairProblem(main, small, memory * GIB) === undefined).toBe(fits)
  })

  it("names both files, what they take and the limit", () => {
    expect(pairProblem(qwen, e4b, 36 * GIB)).toBe(
      "qwen3.6-35b-a3b (22.1 GB file) and gemma-4-e4b (5.2 GB file) do not fit in memory together: running both takes about 34.1 GB, and the limit is 29.0 GB, 75% of this machine's memory. Choose a smaller profile, or turn the small model off with llama use --small --off"
    )
  })

  it("refuses one profile in both slots, however much memory there is", () => {
    expect(pairProblem(e4b, e4b, 512 * GIB)).toBe(
      "gemma-4-e4b cannot be both the main and the small model; pick two different profiles, or turn the small model off with llama use --small --off"
    )
  })
})
