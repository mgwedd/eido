import { describe, expect, test } from "vitest"

import type { StackSetup } from "../generated/types"
import { validateGateSetup } from "../generated/validators"
import { composeSetup } from "./compose"
import { FEATURES } from "./features/index"
import { fact } from "./facts"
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
    // Begun and not finished: it stands in the list, and nobody is led there.
    expect(setup.features.find(({ id }) => id === "proton-mail")?.state).toBe(
      "part"
    )
    expect(setup.forYou).not.toContain("proton-mail/password")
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

  /** An owner's Mac from before there was a guided setup, right after the update that brings it. */
  const LONG_AGO = [
    fact("mac.filevault", "on"),
    fact("mac.login-agent", "on"),
    fact("vault.keychain", "ready"),
    fact("phone-access.tailscale", "running"),
    fact("phone-access.address", "ok"),
    fact("passkeys.count", "one"),
    fact("alerts.sender", "set"),
    fact("alerts.devices", "none"),
    fact("backup.setup", "no-password"),
    fact("model.file", "ready"),
    fact("model.choice", "before"),
    fact("model.server", "answering"),
    fact("profile.person", "set"),
    fact("claude.relay", "answering"),
    fact("claude.link", "connected"),
    fact("access.defaults", "waiting"),
  ]

  test("an owner of long standing is asked only what the update brought", () => {
    const setup = composeSetup(features, mac(), LONG_AGO)
    expect(setup.settled).toBe(true)
    expect(setup.forYou).toEqual(["access/defaults", "model/smaller"])
    // Shown once, long ago, and nothing can prove that it was kept.
    expect(stepOf(setup, "passkeys/recovery-key")).toBeUndefined()
    expect(setup.features.find(({ id }) => id === "passkeys")?.state).toBe("on")
    // What they never finished is worth knowing, and no fault.
    expect(setup.problems.map(({ level }) => level)).not.toContain("warn")
    expect(setup.problems.map(({ check }) => check)).toEqual(
      expect.arrayContaining(["alerts.devices", "backup.setup"])
    )
  })

  test("what broke is a problem again once it had been set up", () => {
    const done = { version: 1, state: "done" as const, at: AT }
    const setup = composeSetup(
      features,
      mac({ records: [{ step: "alerts/device", ...done }] }),
      LONG_AGO
    )
    expect(
      setup.problems.find(({ check }) => check === "alerts.devices")?.level
    ).toBe("warn")
  })

  test("someone new is led through what eido needs, and is through once eido knows them", () => {
    const fresh = LONG_AGO.filter(
      ({ check }) => !/^(model|profile|claude|access)/.test(check)
    )
    const at = (...more: Fact[]) =>
      composeSetup(features, mac(), [
        ...fresh,
        fact("access.defaults", "nobody"),
        ...more,
      ])
    const first = at(
      fact("model.file", "missing"),
      fact("model.choice", "suggested")
    )
    expect(first.settled).toBe(false)
    expect(first.forYou).toEqual([
      "passkeys/recovery-key",
      "model/download",
      "model/keep-running",
      "profile/who",
    ])
    expect(at(fact("profile.person", "set")).settled).toBe(true)
    // Leaving the last step for later is an answer too.
    const left = composeSetup(
      features,
      mac({
        records: [
          { step: "profile/who", version: 1, state: "skipped", at: AT },
        ],
      }),
      fresh
    )
    expect(left.settled).toBe(true)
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
