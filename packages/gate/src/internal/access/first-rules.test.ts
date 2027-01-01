import {
  ACCESS_AREAS,
  ACCESS_HIDES,
  ACCESS_PARTIES,
  areaThing,
  decide,
  groupsOf,
  KIND_ACCESS,
  validateGateAccessRules,
} from "@eido/schemas"
import type {
  ConnectorOperation,
  GateAccessRules,
  GateAssistantAccess,
  GateAssistantEmailRules,
  Intent,
} from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import { EMAILS_UNASKED_PER_DAY } from "../assistant/email-rules"
import { openControlDb } from "../control-db"
import { decideStep } from "../decisions/places"
import { stepRules } from "../decisions/step-rules"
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
import { firstRules } from "./first-rules"
import { accessLayers, accessState } from "./layers"
import {
  oldEmailWent,
  oldKindRan,
  oldOffered,
  oldProposalRan,
} from "./old-decision.test-support"
import type { Known, OldSettings } from "./old-decision.test-support"
import {
  signedAssistantAccess,
  signedPermissions,
  wroteTo,
} from "./old-settings.test-support"

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

const THINGS_TOOLS = [
  ["propose_things_todo", "things.add_todo"],
  ["propose_things_project", "things.add_project"],
  ["propose_things_update", "things.update_todo"],
  ["propose_things_schedule", "things.schedule_todo"],
  ["propose_things_complete", "things.complete_todo"],
  ["propose_things_cancel", "things.cancel_todo"],
] as const
const READS = {
  todos: [
    "things_list",
    "things_due",
    "things_todo",
    "things_projects",
    "things_areas_tags",
    "reminders_list",
  ],
  calendar: ["calendar_events", "calendar_list", "calendar_busy"],
} as const
const PROPOSALS = {
  todos: [
    ...THINGS_TOOLS.map(([name]) => name),
    "propose_reminder",
    "propose_reminder_complete",
  ],
  calendar: ["propose_calendar_event", "propose_calendar_event_update"],
  email: ["propose_email"],
} as const

/** Things as eido ships it: every change can be taken back. */
const thingsOps = (reversible: boolean) =>
  THINGS_OPS.map((operation) =>
    reversible
      ? { ...operation, reversibility: "reversible" as const }
      : operation
  )

function made(reversible = true): Setup {
  current?.cleanup()
  current = setup([
    manifest("mail", MAIL_OPS),
    manifest("calendar", CALENDAR_OPS),
    manifest("files", FILE_OPS),
    manifest("things", thingsOps(reversible)),
  ])
  return current
}

const operationFor = (
  kind: Intent["kind"],
  reversible: boolean
): Pick<ConnectorOperation, "reversibility" | "defaultTier"> =>
  [...MAIL_OPS, ...CALENDAR_OPS, ...FILE_OPS, ...thingsOps(reversible)].find(
    (operation) => operation.intentKind === kind
  ) ?? { reversibility: "irreversible", defaultTier: "approval" }

const emailOn = (
  email: Partial<GateAssistantEmailRules>
): GateAssistantAccess => ({
  tools: [{ name: "propose_email", enabled: true, approval: "rules" }],
  email: {
    business: "known_address",
    holdSensitive: true,
    perDay: 10,
    allow: [],
    ask: [],
    ...email,
  },
})

/** A line's level for the assistant, for an email to one address or a whole area. */
const level = (
  layers: readonly GateAccessRules[],
  area: (typeof ACCESS_AREAS)[number],
  address?: string,
  party = "claude"
) =>
  decide(
    layers,
    {
      area,
      groups:
        address === undefined ? [] : groupsOf(layers, { addresses: [address] }),
    },
    party
  )

describe("the first rules", () => {
  it("give what an untouched gate offered: the planning tools, each step asking", () => {
    const db = openControlDb(":memory:")
    const layers = [firstRules(db).rules]
    expect(validateGateAccessRules(layers[0]).ok).toBe(true)
    expect(level(layers, "todos")).toMatchObject({
      see: 100,
      hide: ["numbers", "sensitive", "contact"],
      act: 1,
    })
    expect(level(layers, "calendar")).toMatchObject({
      see: 80,
      hide: ["numbers", "sensitive", "contact"],
      act: 1,
    })
    for (const area of ["email", "texts", "money", "docs"] as const)
      expect(level(layers, area)).toMatchObject({ see: 0, act: 0 })
    for (const area of ACCESS_AREAS)
      expect(level(layers, area, undefined, "eido").act).toBe(2)
    db.close()
  })

  it("close an area where the owner turned one of its reads off", () => {
    const { db } = made()
    signedAssistantAccess(db, {
      tools: [
        { name: "things_todo", enabled: false },
        { name: "calendar_events", enabled: false },
      ],
    })
    const layers = accessLayers(db)
    expect(level(layers, "todos").see).toBe(0)
    // Busy times stay, as when and nothing else.
    expect(level(layers, "calendar")).toMatchObject({
      see: 11,
      hide: ["numbers", "sensitive", "contact", "amounts", "people"],
    })
  })

  it("let to-do changes run only where all six ran, and stop the area where one was off", () => {
    const { db } = made()
    const auto = (names: readonly string[]) =>
      names.map((name) => ({ name, enabled: true, approval: "auto" as const }))
    const names = THINGS_TOOLS.map(([name]) => name)
    signedAssistantAccess(db, { tools: auto(names) })
    expect(level(accessLayers(db), "todos").act).toBe(2)
    signedAssistantAccess(db, { tools: auto(names.slice(1)) })
    expect(level(accessLayers(db), "todos").act).toBe(1)
    signedAssistantAccess(db, {
      tools: [...auto(names), { name: "propose_reminder", enabled: false }],
    })
    expect(level(accessLayers(db), "todos").act).toBe(0)
  })

  it("keep to-do changes asking where Things could not take one back", () => {
    const { db } = made(false)
    signedAssistantAccess(db, {
      tools: THINGS_TOOLS.map(([name]) => ({
        name,
        enabled: true,
        approval: "auto" as const,
      })),
    })
    expect(level(accessLayers(db), "todos").act).toBe(1)
  })

  it("carry the people the owner listed for email, in email alone", () => {
    const { db } = made()
    signedAssistantAccess(
      db,
      emailOn({
        allow: ["ada@example.com", "example.org"],
        ask: ["bea@example.com", "example.net"],
      })
    )
    const layers = accessLayers(db)
    const act = (address: string) => level(layers, "email", address)
    expect(act("ada@example.com").act).toBe(2)
    expect(act("ada@example.com").actFrom).toMatch(/^group:/)
    expect(act("bea@example.com").act).toBe(1)
    expect(act("cy@mail.example.net").act).toBe(1)
    // A listed domain let itself go but no subdomain, which a company here would include.
    expect(act("dan@example.org").actFrom).toBe("area:email")
    for (const area of ["texts", "calendar", "todos"] as const)
      expect(level(layers, area, "ada@example.com").actFrom).not.toMatch(
        /^group:/
      )
  })

  it("keep holding every tagged address of a mailbox the owner had wait", () => {
    const s = made()
    wroteTo(s, ["bea+work@example.com", "cy@example.com"])
    signedAssistantAccess(
      s.db,
      emailOn({ allow: ["bea+home@example.com"], ask: ["bea@example.com"] })
    )
    const layers = accessLayers(s.db)
    expect(level(layers, "email", "bea+work@example.com").act).toBe(1)
    // Let itself go once, but the line for its mailbox holds it too.
    expect(level(layers, "email", "bea+home@example.com").act).toBe(1)
    expect(level(layers, "email", "cy@example.com").act).toBe(2)
  })

  it.each([
    [
      "they asked for fewer emails a day than the gate now allows",
      { perDay: 9 },
    ],
    ["they had every business wait", { business: "ask" as const }],
  ])("make every email ask where %s", (_, email) => {
    const { db } = made()
    signedAssistantAccess(db, emailOn(email))
    expect(level(accessLayers(db), "email").act).toBe(1)
  })

  it("asks for every email when a mailbox on the ask list has too many addresses to name", () => {
    const s = made()
    wroteTo(
      s,
      Array.from({ length: 20 }, (_, n) => `bea+${String(n)}@example.com`)
    )
    signedAssistantAccess(
      s.db,
      emailOn({ ask: ["bea@example.com"], allow: ["ada@example.com"] })
    )
    const layers = accessLayers(s.db)
    expect(level(layers, "email").act).toBe(1)
    expect(level(layers, "email", "ada@example.com").act).toBe(1)
  })

  it("have eido itself ask in an area where the owner made it ask for one kind", () => {
    const { db } = made()
    signedPermissions(db, {
      version: 1,
      tiers: { "calendar.edit": "approval", "email.trash": "approval" },
    })
    const act = (area: "calendar" | "email" | "docs") =>
      level(accessLayers(db), area, undefined, "eido").act
    expect(act("calendar")).toBe(1)
    // It always asked before a delete, so that says nothing about the rest of the mail.
    expect(act("email")).toBe(2)
    expect(act("docs")).toBe(2)
  })
})

// A small fixed generator (mulberry32), so a failure is the same failure on every run.
function random(seed: number) {
  let state = seed
  return (max: number) => {
    state = (state + 0x6d_2b_79_f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * max)
  }
}

const POOL = [
  "ada@example.com",
  "ada+shop@example.com",
  "bea@example.org",
  "bea@mail.example.org",
  "cy@example.net",
  "dan@gmail.com",
  "dan+list@gmail.com",
  "eve@shop.example.net",
] as const
const ENTRIES = [
  ...POOL,
  "example.com",
  "example.org",
  "mail.example.org",
  "example.net",
] as const

describe("invariant: the update never lets anyone do or see what the owner had refused", () => {
  it("holds for every reader, step, person and kind of change, over random earlier settings", () => {
    const next = random(23)
    const some = <T>(items: readonly T[], one: number) =>
      items.filter(() => next(one) === 0)
    const pick = <T>(items: readonly [T, ...T[]]): T =>
      items[next(items.length)] ?? items[0]
    const seen = {
      read: 0,
      busy: 0,
      ran: 0,
      listed: 0,
      known: 0,
      held: 0,
      apart: 0,
    }

    const holds = (
      s: Setup,
      reversible: boolean,
      written: readonly string[]
    ) => {
      // One run in two starts from everything on, or the widest rules would almost never occur.
      const generous = next(2) === 0
      const tool = (
        name: string,
        modes: readonly ["each", ...("each" | "policy" | "auto" | "rules")[]]
      ) =>
        next(generous ? 12 : 3) === 0
          ? next(2) === 0
            ? []
            : [{ name, enabled: false }]
          : [
              {
                name,
                enabled: true,
                approval: generous ? (modes.at(-1) ?? "each") : pick(modes),
              },
            ]
      const access: GateAssistantAccess = {
        tools: [
          ...[...READS.todos, ...READS.calendar].flatMap((name) =>
            next(generous ? 20 : 4) === 0
              ? [{ name, enabled: next(3) === 0 }]
              : []
          ),
          ...THINGS_TOOLS.flatMap(([name]) =>
            tool(name, ["each", "policy", "auto"])
          ),
          ...["propose_reminder", "propose_reminder_complete"].flatMap((name) =>
            tool(name, ["each", "policy"])
          ),
          ...PROPOSALS.calendar.flatMap((name) =>
            tool(name, ["each", "policy"])
          ),
          ...tool("propose_email", ["each", "rules"]),
        ],
        email: {
          business: pick(["known_address", "any", "ask"]),
          holdSensitive: next(2) === 0,
          perDay: pick([0, 5, 10, 20, 50]),
          allow: some(ENTRIES, 4),
          ask: some(ENTRIES, 6),
        },
      }
      const overlay = Object.fromEntries(
        [...MAIL_OPS, ...CALENDAR_OPS, ...FILE_OPS, ...thingsOps(reversible)]
          .filter(() => next(generous ? 25 : 6) === 0)
          .map(({ intentKind, reversibility }) => [
            String(intentKind),
            reversibility === "reversible" && next(2) === 0
              ? ("auto" as const)
              : ("approval" as const),
          ])
      )
      if (next(8) > 0) signedAssistantAccess(s.db, access)
      else access.tools = []
      if (next(4) > 0) signedPermissions(s.db, { version: 1, tiers: overlay })
      else for (const kind of Object.keys(overlay)) delete overlay[kind]
      const old: OldSettings = { access, overlay }
      const known: Known = {
        addresses: new Set(written),
        businesses: new Set(
          written.flatMap((address) => address.split("@")[1] ?? [])
        ),
      }
      const state = accessState(s.db)
      expect(state).toMatchObject({ verified: true, chosen: false })
      const { layers, off } = state
      const wrong = (what: string) =>
        new Error(`${what}: ${JSON.stringify({ old, written, layers })}`)

      for (const name of [...READS.todos, ...READS.calendar])
        if (oldOffered(old, name) === off?.has(name))
          throw wrong(`${name} is not as it was`)
      // Reading, for the area and for anything with any of these people on it.
      for (const address of [undefined, ...POOL]) {
        for (const area of ACCESS_AREAS) {
          const { see, hide, act } = level(layers, area, address)
          const reads =
            area === "todos" || area === "calendar" ? READS[area] : undefined
          if (see > 0) {
            // Nothing but when: all that busy times said.
            const busy = see <= 11 && hide.length === ACCESS_HIDES.length - 1
            const needed = busy ? ["calendar_busy"] : reads
            if (needed === undefined || (busy && area !== "calendar"))
              throw wrong(`${area} was never readable`)
            if (!needed.every((name) => oldOffered(old, name)))
              throw wrong(`${area} reads more than its tools did`)
            for (const kind of ["numbers", "sensitive", "contact"] as const)
              if (!hide.includes(kind)) throw wrong(`${area} hides less`)
            if (!busy) seen.read++
            else seen.busy++
          }
          const steps =
            area === "todos" || area === "calendar" || area === "email"
              ? PROPOSALS[area]
              : undefined
          if (act > 0) {
            if (steps === undefined) throw wrong(`${area} never took a step`)
            if (!steps.every((name) => oldOffered(old, name)))
              throw wrong(`${area} takes a step it could not propose`)
          }
          if (area === "todos" && act === 2) {
            for (const [name, kind] of THINGS_TOOLS)
              if (
                !oldProposalRan(old, name, kind, operationFor(kind, reversible))
              )
                throw wrong(`${kind} ran only with the passkey`)
            seen.ran++
          }
        }
        // An email goes without the passkey to someone the owner's line names, or to an address
        // they wrote to before at a business, where the area lets it.
        if (address === undefined) continue
        const { act, actFrom } = level(layers, "email", address)
        const domain = address.split("@")[1] ?? ""
        const listed = actFrom !== areaThing("email")
        const goes =
          act === 2 &&
          (listed ||
            (known.addresses.has(address) &&
              known.businesses.has(domain) &&
              domain !== "gmail.com"))
        if (goes && !oldEmailWent(old, address, known))
          throw wrong(`an email to ${address} waited`)
        if (goes && (access.email?.perDay ?? 0) < EMAILS_UNASKED_PER_DAY)
          throw wrong("more emails go in a day")
        if (goes) seen[listed ? "listed" : "known"]++
      }

      // Each to-do change does exactly what its own tool did, whatever the other tools say.
      const steps = stepRules(s.db)
      for (const [name, kind] of THINGS_TOOLS) {
        const did = !oldOffered(old, name)
          ? 0
          : oldProposalRan(old, name, kind, operationFor(kind, reversible))
            ? 2
            : 1
        const { act } = decideStep(steps, "claude", sample(kind))
        if (act !== did) throw wrong(`${kind} went from ${did} to ${act}`)
        if (level(layers, "todos").act !== act) seen.apart++
      }

      for (const [kind, { area, unasked }] of Object.entries(KIND_ACCESS)) {
        if (unasked["eido"] === undefined) continue
        const intentKind = sample(kind as Intent["kind"]).kind
        const { act } = level(layers, area, undefined, "eido")
        const ran = oldKindRan(
          old,
          intentKind,
          operationFor(intentKind, reversible)
        )
        if (act === 2 && !ran) throw wrong(`eido asked before ${kind}`)
        if (act < 2) seen.held++
      }
      for (const party of [...ACCESS_PARTIES.map(({ id }) => id), "other"])
        if (
          party !== "eido" &&
          party !== "claude" &&
          ACCESS_AREAS.some((area) => {
            const one = level(layers, area, undefined, party)
            return one.see > 0 || one.act > 0
          })
        )
          throw wrong(`${party} gets something`)
    }
    // The emails the owner signed and sent take the longest, so many settings share them.
    for (const reversible of [true, false])
      for (const written of [[], some(POOL, 2), some(POOL, 2)]) {
        const s = made(reversible)
        if (written.length > 0) wroteTo(s, written)
        for (let run = 0; run < 16; run++) {
          s.db.exec("SAVEPOINT run")
          holds(s, reversible, written)
          s.db.exec("ROLLBACK TO run; RELEASE run")
        }
      }
    // Every way of allowing something came up, so none of the checks above passed by silence.
    for (const [what, times] of Object.entries(seen))
      expect([what, times > 5]).toEqual([what, true])
    // About a second, and several on a busy runner.
  }, 20_000)
})
