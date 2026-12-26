import { TRIAL_ENV } from "@eido/schemas"
import { describe, expect, it } from "vitest"

import {
  apiSettingProblem,
  isSettingKey,
  parseStackSettings,
} from "./settings.ts"

// A trial start answers nothing but GET /trial (ADR 0025), so a setting that could turn one on
// would let anything that writes settings take eido away from the owner.
describe("a trial cannot be turned on from the settings", () => {
  it("is no setting, in stack.env or through the supervisor", () => {
    expect(isSettingKey(TRIAL_ENV)).toBe(false)
    expect(() => parseStackSettings(`${TRIAL_ENV}=1\n`)).toThrow(TRIAL_ENV)
    expect(apiSettingProblem(TRIAL_ENV, "1")).toContain(TRIAL_ENV)
  })
})
