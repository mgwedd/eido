import { describe, expect, test } from "vitest"
import type { StackUpdate } from "../generated/types"
import {
  blockedProblem,
  installFact,
  lastUpdateFact,
  lastUpdateProblem,
} from "./index"

type Last = NonNullable<StackUpdate["last"]>
const last = (over: Partial<Last>): Last => ({
  from: "a".repeat(40),
  commit: "b".repeat(40),
  result: "installed",
  at: "2026-12-24T10:00:00.000Z",
  news: [],
  seen: false,
  ...over,
})

describe("the updater's codes in the doctor's words", () => {
  test("an update that can go in is no problem; one that cannot has a next step", () => {
    expect(installFact(undefined)).toEqual({
      check: "updates.install",
      code: "ready",
    })
    expect(blockedProblem("no_login_agent")).toMatchObject({
      code: "no-login-agent",
      fix: { kind: "terminal", command: "pnpm stack:install" },
    })
  })

  test("an update that is in has no reason and is no problem", () => {
    expect(lastUpdateFact(last({ why: "unknown" }))).toEqual({
      check: "updates.last",
      code: "installed",
    })
    expect(lastUpdateProblem(last({}))).toBeUndefined()
  })

  test("one that went back says why, also when nobody knows", () => {
    expect(
      lastUpdateProblem(last({ result: "went_back", why: "did_not_start" }))
        ?.means
    ).toBe("Nothing was lost. The new version did not start.")
    expect(
      lastUpdateProblem(
        last({ result: "went_back", why: "did_not_answer", lost: true })
      )?.means
    ).toBe(
      "What you asked, added or changed in the app while the new version ran was not kept. The new version started and did not answer."
    )
    expect(
      lastUpdateProblem(last({ result: "stuck", why: "unknown", lost: true }))
        ?.means
    ).toContain("was not kept. eido does not know why.")
    expect(lastUpdateFact(last({ result: "stuck" }))).toEqual({
      check: "updates.last",
      code: "stuck",
      detail: "eido does not know why.",
    })
  })
})
