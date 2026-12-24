import type { GateAccessRules, Intent } from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import { wroteTo } from "../access/old-settings.test-support"
import { judgeEmail, recipientDomains } from "../assistant/email-rules"
import { editIntent, propose, transition } from "../intents"
import { passkeyApprover, sample, setup, signedAccess } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { decideStep } from "./places"
import { senderKinds, stepRules } from "./step-rules"

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

type Email = Extract<Intent, { kind: "email.send" }>
const emailTo = (to: string, subject = "Saturday"): Email => {
  const email = sample("email.send", {
    to: [to],
    subject,
    body: "Could we meet at ten?",
  })
  if (email.kind !== "email.send") throw new Error("not an email")
  return email
}

const kindLine = (kind: string, act: 0 | 1 | 2) => ({
  groups: [
    {
      id: kind,
      kind: "sender" as const,
      name: kind,
      match: [kind],
      about: "",
      areas: [],
    },
  ],
  line: { party: "claude", thing: `group:email/${kind}`, act },
})
/** Rules for email: what holds for every one, and a line for one kind of sender. */
const rules = (
  every: 0 | 1 | 2,
  kind: string,
  act: 0 | 1 | 2
): Partial<GateAccessRules> => {
  const { groups, line } = kindLine(kind, act)
  return {
    groups,
    lines: [{ party: "claude", thing: "area:email", act: every }, line],
  }
}

describe("the kinds of sender the gate knows", () => {
  it("are read from the emails the owner signed and eido sent", () => {
    current = setup()
    wroteTo(current, ["Ada@example.com", "bea@gmail.com"])
    const kinds = senderKinds(current.db)
    expect(kinds("ada@Example.com")).toEqual(["written", "written-business"])
    expect(kinds("bea@gmail.com")).toEqual(["written"])
    for (const other of [
      "cy@example.com",
      "ada+x@example.com",
      "Ada <ada@example.com>",
      "ada@mail.example.com",
      "written",
    ])
      expect(kinds(other), other).toEqual(["new"])
  })

  it("leave out an email that went without asking, and one that is not sent yet", () => {
    current = setup()
    const s = current
    signedAccess(s.db, {
      lines: [{ party: "claude", thing: "area:email", act: 1 }],
    })
    const add = (to: string) => {
      const result = propose(s.db, s.policy, {
        intent: emailTo(to),
        origin: "reactive",
        party: "claude",
      })
      if (!result.ok) throw new Error(result.code)
      return result.intentId
    }
    const waiting = add("ada@example.com")
    passkeyApprover(s.db)(waiting)
    expect(senderKinds(s.db)("ada@example.com")).toEqual(["new"])
    transition(s.db, waiting, "executed", "executor")
    expect(senderKinds(s.db)("ada@example.com")).toContain("written")
    s.db.prepare("UPDATE intents SET tier = 'auto' WHERE id = ?").run(waiting)
    expect(senderKinds(s.db)("ada@example.com")).toEqual(["new"])
  })

  it("do not count a domain the owner called personal as a business", () => {
    current = setup()
    const s = current
    signedAccess(s.db, {
      lines: [{ party: "claude", thing: "area:email", act: 1 }],
    })
    const email = emailTo("ada@family.example")
    const [domain] = recipientDomains(s.db, email.args)
    if (domain === undefined) throw new Error("no domain")
    const added = propose(s.db, s.policy, {
      intent: { ...email, recipientDomains: [domain] },
      origin: "reactive",
      party: "claude",
    })
    if (!added.ok) throw new Error(added.code)
    // They changed what the card said of it, then approved.
    const changed = editIntent(
      s.db,
      s.policy,
      added.intentId,
      { ...email, recipientDomains: [{ ...domain, kind: "personal" }] },
      "approver"
    )
    if (!changed.ok) throw new Error(changed.code)
    passkeyApprover(s.db)(changed.intentId)
    transition(s.db, changed.intentId, "executed", "executor")
    expect(senderKinds(s.db)("ada@family.example")).toEqual(["written"])
  })
})

describe("a line for a kind of sender on a step", () => {
  const act = (s: Setup, to: string) =>
    decideStep(stepRules(s.db), "claude", emailTo(to)).act

  it("speaks for who the gate knows the owner wrote to, and for nobody else", () => {
    current = setup()
    wroteTo(current, ["ada@example.com"])
    signedAccess(current.db, rules(1, "written", 2))
    expect(act(current, "ada@example.com")).toBe(2)
    expect(act(current, "cy@example.com")).toBe(1)
    signedAccess(current.db, rules(2, "new", 0))
    expect(act(current, "ada@example.com")).toBe(2)
    expect(act(current, "cy@example.com")).toBe(0)
  })

  it("invariant: never lets an email past the checks a name would not get it past", () => {
    current = setup()
    const s = current
    wroteTo(s, ["ada@example.com", "bea@gmail.com"])
    for (const kind of ["written", "written-business"]) {
      signedAccess(s.db, rules(1, kind, 2))
      const judge = (email: Email) =>
        judgeEmail(
          s.db,
          { ...stepRules(s.db), party: "claude" },
          email,
          s.policy.sensitivity
        )
      expect(judge(emailTo("ada@example.com"))).toEqual({
        go: true,
        rule: "known_address",
      })
      expect(judge(emailTo("bea@gmail.com")).go).toBe(false)
      expect(judge(emailTo("cy@example.com")).go).toBe(false)
      for (const body of [
        "The code is 482913",
        "See https://example.org",
        "I accept your offer",
      ]) {
        const email = emailTo("ada@example.com")
        expect(
          judge({ ...email, args: { ...email.args, body } }).go,
          body
        ).toBe(false)
      }
    }
  })

  it("makes a step wait where nobody can tell whose mail it touches", () => {
    current = setup()
    signedAccess(current.db, {
      groups: kindLine("bulk", 0).groups,
      lines: [
        { party: "eido", thing: "area:email", act: 2 },
        { party: "eido", thing: "group:bulk", act: 0 },
        { party: "claude", thing: "area:todos", act: 2 },
        { party: "claude", thing: "group:bulk", act: 0 },
      ],
    })
    const at = stepRules(current.db)
    expect(decideStep(at, "eido", sample("email.archive")).act).toBe(1)
    // Nobody sends the owner a to-do.
    expect(decideStep(at, "claude", sample("things.add_todo")).act).toBe(2)
  })
})
