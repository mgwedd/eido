import { describe, expect, test } from "vitest"

import type { StackSetup } from "../generated/types"
import { validateGateSetup } from "../generated/validators"
import { composeSetup } from "./compose"
import { FEATURES } from "./features/index"
import { fact } from "./index"
import type { Fact, SetupFeature } from "./model"

const features: readonly SetupFeature[] = FEATURES
const AT = "2026-12-24T10:00:00.000Z"

const mac = (change: Partial<StackSetup> = {}): StackSetup => ({
  install: { platform: "darwin", plane: "single" },
  facts: [],
  records: [],
  repaired: [],
  ...change,
})

const stepOf = (setup: ReturnType<typeof composeSetup>, key: string) => {
  const [feature, step] = key.split("/")
  return setup.features
    .find(({ id }) => id === feature)
    ?.steps.find(({ id }) => id === step)
}

describe("composeSetup", () => {
  test("puts the facts of the Mac, the gate and core together", () => {
    const setup = composeSetup(
      features,
      mac({
        facts: [fact("proton-mail.bridge", "running")],
        records: [
          { step: "proton-mail/trust", version: 1, state: "skipped", at: AT },
        ],
        repaired: [{ repair: "start-core", at: AT }],
      }),
      [fact("proton-mail.connection", "refused")]
    )
    expect(setup.mac).toBe("answering")
    expect(stepOf(setup, "proton-mail/bridge-start")?.state).toBe("done")
    expect(stepOf(setup, "proton-mail/trust")?.state).toBe("skipped")
    expect(stepOf(setup, "proton-mail/password")?.state).toBe("todo")
    expect(setup.forYou).toContain("proton-mail/password")
    expect(setup.problems).toEqual([
      {
        check: "proton-mail.connection",
        code: "refused",
        feature: "proton-mail",
        title: "Proton Mail",
        level: "warn",
        says: "Bridge refused the password eido has.",
        means:
          "No new Proton mail reaches eido. Bridge makes a new password when you sign in to it again.",
        fix: {
          kind: "open",
          label: "Enter the Bridge password",
          thing: "connections",
          params: [{ name: "connector", value: "proton-mail" }],
        },
      },
    ])
    expect(setup.repaired).toEqual([
      {
        says: "Started the part that reads your mail and files again.",
        at: AT,
      },
    ])
  })

  test("leaves out the steps of another kind of computer", () => {
    const keys = (install: StackSetup["install"]) =>
      composeSetup(features, mac({ install }), [])
        .features.flatMap(({ id, steps }) => steps.map((s) => `${id}/${s.id}`))
        .filter((key) => /^(mac|backup|proton-mail)\//.test(key))
    expect(keys({ platform: "linux", plane: "single" })).toEqual([
      "proton-mail/account",
      "proton-mail/password",
    ])
    expect(keys({ platform: "darwin", plane: "split" })).not.toContain(
      "backup/nightly"
    )
  })

  test("while the Mac's part is silent, shows what the others know and sends nobody anywhere", () => {
    const setup = composeSetup(features, undefined, [
      fact("passkeys.count", "one"),
      fact("gmail.sign-in", "no-writing"),
    ])
    expect(setup.mac).toBe("not-answering")
    expect(
      setup.features.map(({ id, steps }) => [id, steps.map((s) => s.id)])
    ).toEqual([
      ["passkeys", ["first", "second"]],
      ["gmail", ["read", "write"]],
    ])
    expect(setup.forYou).toEqual([])
    expect(setup.problems.map(({ check }) => check)).toEqual([
      "gmail.sign-in",
      "passkeys.count",
    ])
  })

  /** One round per code, so that every sentence and every action goes through the reply once. */
  const rounds = Math.max(
    ...features.flatMap(({ checks }) =>
      checks.map(({ codes }) => Object.keys(codes).length)
    )
  )
  test.each(Array.from({ length: rounds }, (_, round) => round))(
    "every answer, action and tip fits the reply the apps read (round %i)",
    (round) => {
      const all = features.flatMap(({ checks }): Fact[] =>
        checks.flatMap(({ id, codes }) => {
          const code = Object.keys(codes)[round]
          return code === undefined
            ? []
            : [{ check: id, code, detail: "x".repeat(200) }]
        })
      )
      const setup = composeSetup(
        features,
        mac({
          repaired: [
            { repair: "start-model", at: AT },
            { repair: "apply-routes", at: AT },
            { repair: "start-relay-agent", at: AT },
            { repair: "clean-old-versions", at: AT },
          ],
        }),
        all
      )
      expect(
        validateGateSetup(JSON.parse(JSON.stringify(setup)))
      ).toMatchObject({ ok: true })
    }
  )
})
