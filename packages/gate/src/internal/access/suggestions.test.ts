import type { GateAccessLine, GateAccessRules, Intent } from "@eido/schemas"
import { validateGateAccessSuggestion } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { issueNonce, reject } from "../approvals"
import { editIntent, expireAllClosed, propose } from "../intents"
import {
  CALENDAR_OPS,
  MAIL_OPS,
  manifest,
  passkeyApprover,
  sample,
  setup,
  signedAccess,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { accessSuggestions, declineSuggestion } from "./suggestions"

const START = Date.parse("2026-12-01T09:00:00.000Z")
const DAY = 86_400_000

let s: Setup
let approve: (id: string) => void
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START })
  s = setup([
    manifest("mail", MAIL_OPS),
    manifest("calendar", CALENDAR_OPS),
    manifest("things", THINGS_OPS),
  ])
  approve = passkeyApprover(s.db)
  signedAccess(s.db, rules())
})
afterEach(() => {
  s.cleanup()
  vi.useRealTimers()
})

const line = (
  thing: string,
  act: 0 | 1 | 2,
  party = "claude"
): GateAccessLine => ({ party, thing, act })
const rules = (
  lines: GateAccessLine[] = [line("area:todos", 1), line("area:email", 1)],
  rest: Partial<GateAccessRules> = {}
): GateAccessRules => ({ edition: 1, dial: 0, groups: [], lines, ...rest })
const offered = (one = rules()) =>
  accessSuggestions(s.db, { layers: [one] }, Date.now())

type How = "read" | "reflex" | "unopened" | "rejected" | "changed" | "closed"
let made = 0

/** One change that waited, answered this way. */
function answer(
  how: How,
  kind: Intent["kind"] = "things.schedule_todo",
  options: {
    args?: Record<string, unknown>
    party?: string
    origin?: "task" | "proactive"
    flagged?: boolean
    byStandIn?: boolean
  } = {}
): void {
  made++
  const args = kind.startsWith("things.")
    ? kind === "things.add_todo" || kind === "things.add_project"
      ? { title: `To-do ${String(made)}` }
      : { id: `todo-${String(made)}` }
    : {}
  const result = propose(s.db, s.policy, {
    intent: sample(kind, { ...args, ...options.args }),
    origin: options.origin ?? "task",
    party: options.party ?? "claude",
    ...(options.flagged === true
      ? { injection: { reasons: ["fence-tag"] } }
      : {}),
    ...(options.byStandIn === true ? { wording: String(made) } : {}),
  })
  if (!result.ok) throw new Error(result.code)
  expect(result.state).toBe("pending")
  const id = result.intentId
  vi.advanceTimersByTime(60_000)
  if (how !== "unopened") issueNonce(s.db, id)
  vi.advanceTimersByTime(how === "reflex" ? 2_999 : 3_000)
  if (how === "rejected") reject(s.db, id)
  else if (how === "closed") {
    // The rule was closed while it waited, and opened again later.
    signedAccess(s.db, rules([line("area:todos", 0)]))
    expect(expireAllClosed(s.db)).toBe(1)
    signedAccess(s.db, rules())
  } else if (how === "changed")
    editIntent(
      s.db,
      s.policy,
      id,
      sample(kind, { ...args, when: "tomorrow" }),
      "approver"
    )
  else approve(id)
}
const times = (count: number, work: () => void) => {
  for (let one = 0; one < count; one++) work()
}

describe("asking less", () => {
  it("is suggested after eight of a kind were read and approved, with the line it would draw", () => {
    times(7, () => answer("read"))
    expect(offered()).toEqual([])
    answer("read")
    const [suggestion, ...others] = offered()
    expect(others).toEqual([])
    expect(suggestion).toMatchObject({
      suggests: "relax",
      kind: "things.schedule_todo",
      answers: 8,
      line: { party: "claude", thing: "area:todos", act: 2 },
    })
    expect(validateGateAccessSuggestion(suggestion).ok).toBe(true)
  })

  it.each([
    "not json",
    '{"args":{"id":"other","when":"today"},"kind":"things.schedule_todo"}',
  ])("does not count one whose stored text became %s", (json) => {
    times(8, () => answer("read"))
    s.db.exec("CREATE TEMP TABLE one AS SELECT id FROM intents LIMIT 1")
    s.db
      .prepare(
        "UPDATE intents SET payload_json = ? WHERE id = (SELECT id FROM one)"
      )
      .run(json)
    expect(offered()).toEqual([])
    answer("read")
    expect(offered()).toMatchObject([{ suggests: "relax", answers: 8 }])
  })

  it("keeps the rest of the line as the owner drew it", () => {
    times(8, () => answer("read"))
    const drawn = {
      ...line("area:todos", 1),
      see: 80,
      hide: ["numbers" as const],
    }
    expect(offered(rules([drawn]))[0]?.line).toEqual({ ...drawn, act: 2 })
  })

  it.each<How>(["reflex", "unopened"])(
    "does not count an approval that was %s",
    (how) => {
      times(7, () => answer("read"))
      times(5, () => answer(how))
      expect(offered()).toEqual([])
    }
  )

  it.each<How>(["rejected", "changed"])(
    "is not suggested once one beside them was %s, of another kind too",
    (how) => {
      times(9, () => answer("read"))
      expect(offered()).toHaveLength(1)
      answer(how, "things.schedule_todo")
      expect(offered()).toEqual([])
    }
  )

  it("is not suggested where another kind the line also covers was turned down", () => {
    times(8, () => answer("read"))
    answer("rejected", "things.cancel_todo")
    expect(offered()).toEqual([])
  })

  it("forgets answers older than thirty days", () => {
    times(8, () => answer("read"))
    vi.advanceTimersByTime(29 * DAY)
    expect(offered()).toHaveLength(1)
    vi.advanceTimersByTime(DAY)
    expect(offered()).toEqual([])
  })

  it.each([
    ["one that tells someone else", "email.send"],
    ["one that cannot be taken back", "email.trash"],
  ] as const)("is never suggested for %s", (_, kind) => {
    times(9, () =>
      answer("read", kind, {
        args: kind === "email.send" ? { subject: `Hello ${String(made)}` } : {},
      })
    )
    expect(offered()).toEqual([])
  })

  it("does not count a change that waits whatever the rules say", () => {
    const eido = rules([line("area:todos", 1, "eido")])
    times(9, () =>
      answer("read", "things.add_todo", { party: "eido", origin: "proactive" })
    )
    expect(offered(eido)).toEqual([])
    times(9, () => answer("read", "things.schedule_todo", { flagged: true }))
    times(9, () => answer("read", "things.schedule_todo", { byStandIn: true }))
    expect(offered()).toEqual([])
  })

  it("is not suggested where it runs already", () => {
    times(9, () => answer("read"))
    expect(offered(rules([line("area:todos", 2)]))).toEqual([])
  })
})

describe("asking no more", () => {
  it("is suggested after four of a kind were turned down", () => {
    times(3, () => answer("rejected"))
    expect(offered()).toEqual([])
    answer("rejected")
    expect(offered()).toMatchObject([
      {
        suggests: "tighten",
        kind: "things.schedule_todo",
        answers: 4,
        line: { thing: "area:todos", act: 0 },
      },
    ])
    // A step that ran when it did not matter asks every time first.
    expect(offered(rules([line("area:todos", 2)]))[0]?.line.act).toBe(1)
    expect(offered(rules([line("area:todos", 0)]))).toEqual([])
  })

  it("does not count a change the owner edited: they wanted it, in their own words", () => {
    times(5, () => answer("changed"))
    expect(offered()).toEqual([])
    // Nor is it offered beside ones they did turn down.
    times(5, () => answer("rejected"))
    expect(offered()).toEqual([])
  })

  it.each<How>(["reflex", "unopened"])(
    "is not suggested beside an approval that was %s",
    (how) => {
      times(5, () => answer("rejected"))
      expect(offered()).toHaveLength(1)
      answer(how)
      expect(offered()).toEqual([])
    }
  )

  it("does not count what ended without the owner", () => {
    times(5, () => answer("closed"))
    expect(offered()).toEqual([])
  })

  it("is not suggested once one was approved, of another kind too", () => {
    times(5, () => answer("rejected"))
    answer("read", "things.complete_todo")
    expect(offered()).toEqual([])
  })

  it("names the person whose line decides, not everyone's", () => {
    const ada = rules([line("area:email", 1), line("group:ada", 1)], {
      groups: [
        {
          id: "ada",
          kind: "person",
          name: "Ada",
          match: ["ada@example.com"],
          about: "",
          areas: [],
        },
      ],
    })
    times(4, () =>
      answer("rejected", "email.send", {
        args: { to: ["ada@example.com"], subject: `Hello ${String(made)}` },
      })
    )
    answer("read", "email.send", { args: { to: ["bea@example.org"] } })
    expect(offered(ada).map((one) => one.line)).toEqual([line("group:ada", 0)])
  })
})

it("lists the suggestion that rests on the most answers first", () => {
  times(4, () => answer("rejected"))
  times(6, () =>
    answer("rejected", "email.send", {
      args: { subject: `Hello ${String(made)}` },
    })
  )
  expect(offered().map(({ kind }) => kind)).toEqual([
    "email.send",
    "things.schedule_todo",
  ])
})

describe("turning a suggestion down", () => {
  it("ends it for good", () => {
    times(8, () => answer("read"))
    const id = offered()[0]?.id ?? ""
    expect(declineSuggestion(s.db, { layers: [rules()] }, id, Date.now())).toBe(
      true
    )
    expect(offered()).toEqual([])
    times(8, () => answer("read"))
    expect(offered()).toEqual([])
  })

  it("stores nothing for one eido does not offer", () => {
    expect(
      declineSuggestion(s.db, { layers: [rules()] }, "a".repeat(64), Date.now())
    ).toBe(false)
    expect(
      s.db
        .prepare("SELECT COUNT(*) AS n FROM access_suggestions_declined")
        .get()
    ).toEqual({ n: 0 })
  })
})
