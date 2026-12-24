import { INTENT_KINDS } from "@eido/schemas"
import type { GateAssistantAccess, Intent } from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import { grantedTools } from "../assistant/access"
import { judgeEmail, SUGGESTED_EMAIL_RULES } from "../assistant/email-rules"
import { kindTier, loadPolicy } from "../policy"
import {
  CALENDAR_OPS,
  FILE_OPS,
  MAIL_OPS,
  manifest,
  sample,
  setup,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import {
  oldEmailWent,
  oldKindRan,
  oldOffered,
} from "./old-decision.test-support"
import {
  signedAssistantAccess,
  signedPermissions,
  wroteTo,
} from "./old-settings.test-support"

// Holds the copy of the earlier decisions against the code it was copied from.

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})
const OPS = [...MAIL_OPS, ...CALENDAR_OPS, ...FILE_OPS, ...THINGS_OPS]
const made = (reversible: boolean): Setup => {
  const ops = (list: typeof MAIL_OPS) =>
    list.map((operation) =>
      reversible
        ? { ...operation, reversibility: "reversible" as const }
        : operation
    )
  current = setup([
    manifest("mail", ops(MAIL_OPS)),
    manifest("calendar", ops(CALENDAR_OPS)),
    manifest("files", ops(FILE_OPS)),
    manifest("things", ops(THINGS_OPS)),
  ])
  return current
}

describe("the copy of the earlier decisions", () => {
  it.each([true, false])(
    "lets the same kinds run, with every override (reversible: %s)",
    (reversible) => {
      const s = made(reversible)
      for (const tier of [undefined, "auto", "approval"] as const) {
        const kinds = OPS.filter(
          (op) =>
            tier !== "auto" || reversible || op.reversibility === "reversible"
        ).map((op) => op.intentKind as Intent["kind"])
        const overlay =
          tier === undefined
            ? {}
            : Object.fromEntries(kinds.map((kind) => [kind, tier]))
        signedPermissions(s.db, { version: 1, tiers: overlay })
        const { policy } = loadPolicy(s.db, s.options)
        for (const kind of INTENT_KINDS)
          for (const auto of [false, true]) {
            const op = OPS.find(({ intentKind }) => intentKind === kind)
            if (op === undefined) continue
            const operation = reversible
              ? { ...op, reversibility: "reversible" as const }
              : op
            expect([
              kind,
              tier,
              auto,
              oldKindRan(
                { access: { tools: [] }, overlay },
                kind,
                operation,
                auto
              ),
            ]).toEqual([
              kind,
              tier,
              auto,
              kindTier(s.db, policy, kind, undefined, auto).tier === "auto",
            ])
          }
      }
    }
  )

  it("offers the same tools", () => {
    const s = made(true)
    const access: GateAssistantAccess = {
      tools: [
        { name: "things_list", enabled: false },
        { name: "propose_email", enabled: true, approval: "each" },
      ],
    }
    for (const signed of [undefined, access]) {
      if (signed !== undefined) signedAssistantAccess(s.db, signed)
      const old = { access: signed ?? { tools: [] }, overlay: {} }
      const granted = grantedTools(s.db, [
        "things",
        "proposals",
        "email",
        "status",
      ])
      for (const name of [
        "things_list",
        "things_todo",
        "propose_things_todo",
        "connector_health",
      ])
        expect([name, oldOffered(old, name)]).toEqual([
          name,
          granted.some((grant) => grant.tool.name === name),
        ])
    }
  })

  it("never lets an email go that waited", () => {
    const s = made(true)
    const pool = [
      "ada@example.com",
      "ada+shop@example.com",
      "bea@example.org",
      "bea@mail.example.org",
      "dan@gmail.com",
      "eve@shop.example.net",
    ]
    const written = pool.filter((_, index) => index % 2 === 1)
    wroteTo(s, written)
    const known = {
      addresses: new Set(written),
      businesses: new Set(written.map((one) => one.split("@")[1] ?? "")),
    }
    const lists = [
      [],
      ["ada@example.com"],
      ["example.org"],
      ["mail.example.org", "dan@gmail.com"],
      ["bea@example.org", "example.net"],
    ]
    let went = 0
    for (const business of ["known_address", "any", "ask"] as const)
      for (const allow of lists)
        for (const ask of lists) {
          const email = { ...SUGGESTED_EMAIL_RULES, business, allow, ask }
          const old = {
            access: {
              tools: [
                {
                  name: "propose_email",
                  enabled: true,
                  approval: "rules" as const,
                },
              ],
              email,
            },
            overlay: {},
          }
          for (const address of pool) {
            const intent = sample("email.send", {
              to: [address],
              body: "See you there",
            })
            if (intent.kind !== "email.send") throw new Error("not an email")
            const real = judgeEmail(
              s.db,
              email,
              intent,
              s.policy.sensitivity
            ).go
            const copy = oldEmailWent(old, address, known)
            if (copy) went++
            // The copy waits where the old code went on to guess at a new business.
            if (copy !== real && (copy || business !== "any"))
              throw new Error(JSON.stringify({ email, address, copy, real }))
          }
        }
    expect(went).toBeGreaterThan(50)
  })
})
