import {
  ACCESS_AREAS,
  ACCESS_DIAL,
  confirmFor,
  KIND_ACCESS,
} from "@eido/schemas"
import type { GateAccessLine, GateAccessRules, Intent } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { payloadHash } from "../canonical"
import { sample } from "../test-fixtures"
import {
  confirmStored,
  decideItem,
  decideRecipient,
  decideStep,
  EIDO,
  REMOTE_ASSISTANT,
  unaskedKind,
  UNDOABLE_KINDS,
} from "./places"

const KINDS = Object.keys(KIND_ACCESS) as Intent["kind"][]
const GROUPS: GateAccessRules["groups"] = [
  {
    id: "ada",
    kind: "person",
    name: "Ada",
    match: ["ada@example.com", "5550101234"],
    about: "",
    areas: [],
  },
  {
    id: "garden",
    kind: "topic",
    name: "Garden",
    match: [],
    about: "the plot and what grows there",
    areas: [...ACCESS_AREAS],
  },
]
const rules = (
  ...lines: Omit<GateAccessLine, "party">[]
): GateAccessRules[] => [
  {
    edition: 1,
    dial: 0,
    groups: GROUPS,
    lines: lines.map((line) => ({ party: REMOTE_ASSISTANT, ...line })),
  },
]
const mail = (...addresses: string[]) => ({ addresses, handles: [] })
const step = (layers: GateAccessRules[], intent: Intent) =>
  decideStep({ layers }, REMOTE_ASSISTANT, intent)

describe("decideItem", () => {
  it("finds the person on it by address", () => {
    const layers = rules(
      { thing: "area:email", see: 80, hide: [] },
      { thing: "group:ada", see: 0, hide: [] }
    )
    const see = (address: string) =>
      decideItem(layers, REMOTE_ASSISTANT, {
        area: "email",
        facts: mail(address),
      }).see
    expect(see("bea@example.com")).toBe(80)
    expect(see("ada@example.com")).toBe(0)
  })

  it("invariant: opens a conversation for the one person it is with, and never a group with them", () => {
    const at = (
      facts: { with?: string; others?: string[] },
      ada: Parameters<typeof rules>[0],
      all: Parameters<typeof rules>[0]
    ) => {
      const handles = facts.with === undefined ? [] : [facts.with]
      return decideItem(rules(all, ada), REMOTE_ASSISTANT, {
        area: "texts",
        facts: { addresses: handles, handles, others: facts.others ?? [] },
      })
    }
    const nothing = { thing: "area:texts", see: 0, hide: [] }
    const every = { thing: "area:texts", see: 100, hide: [], act: 1 as const }
    const opened = { ...every, thing: "group:ada" }
    const closed = { thing: "group:ada", see: 0, hide: [], act: 0 as const }
    const ADA = "+15550101234"
    const group = { others: [ADA, "+15550109999"] }
    expect(at({ with: ADA }, opened, nothing)).toMatchObject({
      see: 100,
      act: 1,
    })
    expect(at(group, opened, nothing)).toMatchObject({ see: 0, act: 0 })
    // Whether they ever write there or not, a line that closes them closes the group.
    expect(at(group, closed, every)).toMatchObject({ see: 0, act: 0 })
  })

  it("holds name+tag@ to what closes name@, and lets it have nothing that only name@ was given", () => {
    const at = (address: string, near: number, wide: number) =>
      decideItem(
        rules(
          { thing: "area:email", see: wide, hide: [], act: wide === 0 ? 0 : 2 },
          { thing: "group:ada", see: near, hide: [], act: near === 0 ? 0 : 2 }
        ),
        REMOTE_ASSISTANT,
        { area: "email", facts: mail(address) }
      )
    expect(at("ada+news@example.com", 0, 80)).toMatchObject({
      see: 0,
      act: 0,
      readFrom: "group:ada",
      actFrom: "group:ada",
    })
    expect(at("ada+news@example.com", 80, 0)).toMatchObject({ see: 0, act: 0 })
    expect(at("ada@example.com", 80, 0)).toMatchObject({ see: 80, act: 2 })
  })
})

describe("decideStep", () => {
  it("gives a step the least that anyone it goes to is allowed", () => {
    const layers = rules(
      { thing: "area:email", act: 2 },
      { thing: "group:ada", act: 0 }
    )
    const send = (args: Record<string, unknown>) =>
      step(layers, sample("email.send", { to: ["bea@example.com"], ...args }))
    expect(send({}).act).toBe(2)
    for (const field of ["to", "cc", "bcc"])
      expect(
        send({ [field]: ["cy@example.org", "Ada@example.com"] }),
        field
      ).toMatchObject({ act: 0, actFrom: "group:ada" })
  })

  it("finds who a text goes to and who an event invites", () => {
    const layers = rules(
      { thing: "area:texts", act: 1 },
      { thing: "area:calendar", act: 2 },
      { thing: "group:ada", act: 0 }
    )
    expect(
      step(layers, sample("messages.send", { to: "+15550101234" })).act
    ).toBe(0)
    expect(
      step(layers, sample("messages.send", { to: "+15550109999" })).act
    ).toBe(1)
    expect(
      step(layers, sample("calendar.create", { guests: ["ada@example.com"] }))
        .act
    ).toBe(0)
  })

  it("gives a step on several messages the least that any one of them is allowed", () => {
    const layers = rules(
      { thing: "area:email", act: 2 },
      { thing: "item:email:m2", act: 1 }
    )
    const label = (...messageIds: string[]) =>
      step(layers, sample("email.archive", { messageIds })).act
    expect(label("m1", "m3")).toBe(2)
    expect(label("m1", "m2")).toBe(1)
  })

  it("lets a line for one to-do hold for a change to it", () => {
    const layers = rules(
      { thing: "area:todos", act: 0 },
      { thing: "item:todos:t1", act: 2 }
    )
    const complete = (id: string) =>
      step(layers, sample("things.complete_todo", { id })).act
    expect(complete("t1")).toBe(2)
    expect(complete("t2")).toBe(0)
    expect(step(layers, sample("things.add_todo")).act).toBe(0)
  })

  it("holds a step to the lines for what it puts something in", () => {
    const shut = (thing: string): GateAccessRules => ({
      edition: 1,
      dial: 5,
      groups: [],
      lines: [{ party: "claude", thing, act: 0 }],
    })
    const act = (thing: string, kind: Intent["kind"], args: object) =>
      decideStep({ layers: [shut(thing)] }, "claude", sample(kind, { ...args }))
        .act
    for (const [thing, kind, args, other] of [
      ["todos:p1", "things.add_todo", { project: "p1" }, { project: "p2" }],
      ["todos:a1", "things.add_project", { area: "a1" }, { area: "a2" }],
      ["todos:l1", "apple.reminder_create", { listId: "l1" }, { listId: "l2" }],
      [
        "calendar:c1",
        "apple.event_create",
        { calendarId: "c1" },
        { calendarId: "c2" },
      ],
    ] as const) {
      expect(act(`item:${thing}`, kind, args), kind).toBe(0)
      expect(act(`item:${thing}`, kind, other), kind).toBeGreaterThan(0)
    }
  })

  it.each([0, 1, 2] as const)(
    "makes a step wait where a topic's line at %s might be about it, and never refuses it for that",
    (act) => {
      const at = (area: 0 | 1 | 2) =>
        step(
          rules(
            { thing: "area:todos", act: area },
            { thing: "group:garden", act }
          ),
          sample("things.add_todo")
        ).act
      expect(at(0)).toBe(0)
      expect(at(1)).toBe(1)
      expect(at(2)).toBe(act === 2 ? 2 : 1)
    }
  )

  it("invariant: no topic, however drawn, lets a step do more than the same rules without it", () => {
    for (const kind of KINDS)
      for (let dial = 0; dial < ACCESS_DIAL.length; dial++)
        for (const area of [undefined, 0, 1, 2] as const)
          for (const act of [0, 1, 2] as const) {
            const lines = (topic: boolean): GateAccessRules[] => [
              {
                edition: 1,
                dial,
                groups: GROUPS,
                lines: [
                  ...(area === undefined
                    ? []
                    : ACCESS_AREAS.map((name) => ({
                        party: REMOTE_ASSISTANT,
                        thing: `area:${name}`,
                        act: area,
                      }))),
                  ...(topic
                    ? [
                        {
                          party: REMOTE_ASSISTANT,
                          thing: "group:garden",
                          act,
                        },
                      ]
                    : []),
                ],
              },
            ]
            expect(
              step(lines(true), sample(kind)).act,
              `${kind} ${String([dial, area, act])}`
            ).toBeLessThanOrEqual(step(lines(false), sample(kind)).act)
          }
  })

  it("lets nothing be done by a party nobody knows, or with no rules at all", () => {
    for (const kind of KINDS) {
      for (let dial = 0; dial < ACCESS_DIAL.length; dial++)
        expect(
          decideStep(
            { layers: [{ edition: 1, dial, groups: [], lines: [] }] },
            "someone",
            sample(kind)
          ).act
        ).toBe(0)
      expect(decideStep({ layers: [] }, EIDO, sample(kind)).act).toBe(0)
    }
  })

  it("decides a recipient as it does the whole step", () => {
    const layers = rules(
      { thing: "area:email", act: 2 },
      { thing: "group:ada", act: 1 }
    )
    expect(
      decideRecipient({ layers }, REMOTE_ASSISTANT, "email", "ada@example.com")
    ).toMatchObject({ act: 1, actFrom: "group:ada" })
  })
})

/** How a step of this kind is confirmed, as proposed or as the owner's session edited it. */
const confirmedBy = (
  kind: unknown,
  flag: string | null = null,
  edited: string | null = null
) => confirmStored({ kind, injection_reasons_json: flag, edited_from: edited })

describe("a step that clears an inbox", () => {
  const KIND: GateAccessRules["groups"][number] = {
    id: "new",
    kind: "sender",
    name: "Someone new",
    match: ["new"],
    about: "",
    areas: [],
  }
  /** The step names its list by a hash, so each list of senders has its own. */
  const clearing = (senders: readonly string[] = []): Intent => {
    const intent = sample("email.sort")
    if (intent.kind !== "email.sort") throw new Error("not an email.sort")
    return {
      ...intent,
      args: { ...intent.args, listSha256: payloadHash(senders) },
    }
  }
  const act = (
    lines: Omit<GateAccessLine, "party">[],
    senders?: readonly string[]
  ) =>
    decideStep(
      {
        layers: [
          {
            edition: 1,
            dial: 0,
            groups: [...GROUPS, KIND],
            lines: lines.map((line) => ({ party: EIDO, ...line })),
          },
        ],
        ...(senders === undefined ? {} : { listedSenders: () => senders }),
      },
      EIDO,
      clearing(senders)
    )
  const shops = ["orders@example.com", "news@example.org"]

  it("gets the least that anyone on its list allows", () => {
    const closed = [{ thing: "group:ada", act: 0 as const }]
    expect(act(closed, shops)).toMatchObject({ act: 2, actFrom: "dial" })
    expect(act(closed, [...shops, "ada@example.com"])).toMatchObject({
      act: 0,
      actFrom: "group:ada",
    })
    expect(act(closed, ["ada+list@example.com"]).act).toBe(0)
    const only = [
      { thing: "area:email", act: 0 as const },
      { thing: "group:ada", act: 1 as const },
    ]
    expect(act(only, ["ada@example.com"]).act).toBe(1)
    expect(act(only, ["ada@example.com", ...shops]).act).toBe(0)
  })

  it("is held to its area alone when the gate has no list of senders", () => {
    expect(act([{ thing: "group:ada", act: 0 }]).act).toBe(2)
    expect(act([{ thing: "area:email", act: 0 }], []).act).toBe(0)
  })

  it("waits, and is not closed, by a line for a kind of sender the gate cannot tell", () => {
    expect(act([{ thing: "group:new", act: 0 }], shops).act).toBe(1)
  })
})

describe("how a kind is confirmed and whether it can run unasked", () => {
  it("reads both from the table of kinds, and nothing for a party it does not name", () => {
    expect(unaskedKind("things.add_todo", REMOTE_ASSISTANT)).toBe("runs")
    expect(unaskedKind("email.send", REMOTE_ASSISTANT)).toBe("rules")
    expect(unaskedKind("email.send", EIDO)).toBeUndefined()
    // Names every object has are no parties.
    expect(unaskedKind("things.add_todo", "constructor")).toBeUndefined()
  })

  it("invariant: a tap is never enough for a kind that tells others or cannot be undone, for flagged material, or for a kind eido does not know", () => {
    const passkey = KINDS.filter((kind) => confirmedBy(kind) === "passkey")
    expect(passkey).toEqual(
      expect.arrayContaining([
        "email.send",
        "email.reply",
        "email.forward",
        "email.trash",
        "messages.send",
        "calendar.create",
        "calendar.edit",
        "calendar.delete",
        "apple.event_create",
        "apple.event_update",
        "apple.reminder_create",
        "apple.reminder_complete",
        "file.delete",
        // Undone as easily as archiving, but one of them can move a whole inbox.
        "email.sort",
      ])
    )
    expect(KIND_ACCESS["email.sort"].unasked).toEqual({})
    // Flagged material is signed, but for the owner's own to-dos, which nobody else sees and which
    // can be undone. There it takes what the kind takes.
    for (const kind of KINDS)
      for (const flag of ["{}", '{"reasons":["fence-tag"]}', ""])
        expect(confirmedBy(kind, flag), kind).toBe(
          KIND_ACCESS[kind].area === "todos"
            ? KIND_ACCESS[kind].confirm
            : "passkey"
        )
    expect(confirmedBy("money.send")).toBe("passkey")
    expect(confirmedBy(undefined)).toBe("passkey")
    expect(confirmFor("constructor", false)).toBe("passkey")
  })

  it("invariant: an edited step takes the passkey, but for the owner's own to-dos and drafts", () => {
    const tapped = KINDS.filter(
      (kind) => confirmedBy(kind, null, "original") === "tap"
    )
    expect(tapped.sort()).toEqual([
      "email.draft",
      "things.add_project",
      "things.add_todo",
      "things.cancel_todo",
      "things.complete_todo",
      "things.schedule_todo",
      "things.update_todo",
    ])
    expect(confirmedBy("email.draft", "{}", "original")).toBe("passkey")
  })

  it("lists as undoable what a tap approves but a mail draft, and a file put in the trash", () => {
    expect([...UNDOABLE_KINDS].sort()).toEqual(
      [
        ...KINDS.filter(
          (kind) => confirmedBy(kind) === "tap" && kind !== "email.draft"
        ),
        "file.delete",
      ].sort()
    )
  })
})
