import type { DatabaseSync } from "node:sqlite"
import {
  ACCESS_HIDES,
  areaThing,
  groupThing,
  KIND_ACCESS,
  LATEST_EDITION,
} from "@eido/schemas"
import type {
  AccessAct,
  AccessArea,
  AccessHide,
  GateAccessGroup,
  GateAccessLine,
  GateAccessRules,
  GateAssistantAccess,
  Intent,
} from "@eido/schemas"
import { approvedRecipients } from "../assistant/email-rules"
import { payloadHash } from "../canonical"
import { getPinnedManifest } from "../connectors"
import type { CarriedActs } from "../decisions/places"
import { oldAssistantAccess, oldPermissions } from "./old-settings"

// The owner's first access rules (ADR 0023). Until they save rules of their own, the gate works
// them out on every read from the settings they signed before, and never lets more through than
// those did: where the new scale has no place that means the same, it takes the narrower one. It
// stores nothing, because only the owner can sign. The tool names here are those the old table was
// signed over. They are history, so this list does not follow the assistant's tools.

const REMOTE = "claude"

/** Everything the assistant could read in an area, all of it on unless the owner turned it off. */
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

/** The proposals that could run without the passkey, by the kind of change each makes. */
const RUNS = {
  propose_things_todo: "things.add_todo",
  propose_things_project: "things.add_project",
  propose_things_update: "things.update_todo",
  propose_things_schedule: "things.schedule_todo",
  propose_things_complete: "things.complete_todo",
  propose_things_cancel: "things.cancel_todo",
} as const

/** The ones that always waited, and still do whatever the area's line says. */
const ASKS = {
  todos: ["propose_reminder", "propose_reminder_complete"],
  calendar: ["propose_calendar_event", "propose_calendar_event_update"],
} as const

/** Off until signed on; every other tool named here was on. */
const EMAIL = "propose_email"

const PRIVATE: readonly AccessHide[] = ["numbers", "sensitive", "contact"]
/** The most entries one group holds (its schema's `maxItems`). */
const MOST_MATCHES = 20
/** How many emails a day the gate lets go now. A smaller limit of the owner's cannot be kept. */
const EMAILS_A_DAY = 10

type Reading = { see: number; hide: readonly AccessHide[] }
const NOTHING: Reading = { see: 0, hide: ACCESS_HIDES }

type Table = GateAssistantAccess["tools"]

const enabled = (table: Table, name: string): boolean =>
  table.find((tool) => tool.name === name)?.enabled ?? name !== EMAIL

const untagged = (address: string) => address.replace(/\+[^@]*@/, "@")

/**
 * What each to-do change may do now, and the least of them, which is what one line for all to-dos
 * can say.
 */
function todosActs(
  db: DatabaseSync,
  table: Table,
  held: ReadonlySet<string>
): { act: AccessAct; tools: Map<Intent["kind"], AccessAct> } {
  const things = getPinnedManifest(db, "things")
  const tools = new Map<Intent["kind"], AccessAct>()
  for (const [name, kind] of Object.entries(RUNS)) {
    // `policy` let one run only while its text read as harmless, which the new scale does not say,
    // so it asks. So did a change that Things could not take back.
    const ran =
      table.find((tool) => tool.name === name)?.approval === "auto" &&
      !held.has(kind) &&
      (things?.operations ?? []).every(
        (operation) =>
          operation.intentKind !== kind ||
          (operation.reversibility === "reversible" &&
            operation.defaultTier !== "forbidden")
      )
    tools.set(kind, enabled(table, name) ? (ran ? 2 : 1) : 0)
  }
  const least = [...tools.values()].reduce((a, b) => (a < b ? a : b), 2)
  return {
    act: ASKS.todos.every((name) => enabled(table, name)) ? least : 0,
    tools,
  }
}

type Email = {
  act: AccessAct
  groups: GateAccessGroup[]
  lines: GateAccessLine[]
}

function emailRules(db: DatabaseSync, access: GateAssistantAccess): Email {
  const mode = (act: AccessAct): Email => ({ act, groups: [], lines: [] })
  if (!enabled(access.tools, EMAIL)) return mode(0)
  const rules = access.email
  if (
    rules === undefined ||
    access.tools.find((tool) => tool.name === EMAIL)?.approval !== "rules" ||
    rules.perDay < EMAILS_A_DAY
  )
    return mode(1)
  const result = mode(rules.business === "ask" ? 1 : 2)
  const draw = (entry: string, match: string[], act: AccessAct) => {
    const id = `old-${payloadHash([entry, act]).slice(0, 24)}`
    result.groups.push({
      id,
      kind: entry.includes("@") ? "person" : "company",
      name: entry.slice(0, 80),
      match,
      about: "",
      areas: ["email"],
    })
    result.lines.push({ party: REMOTE, thing: groupThing(id), act })
  }
  // An address on the ask list also held every name+tag of its mailbox. A group matches one address
  // only, so the tagged ones that could otherwise go, those written to before, are named beside it.
  const known = [...approvedRecipients(db)]
  for (const entry of rules.ask) {
    const match = [
      entry,
      ...known.filter((other) => other !== entry && untagged(other) === entry),
    ]
    if (match.length > MOST_MATCHES) return mode(1)
    draw(entry, match, 1)
  }
  // A listed domain let its own addresses go and no subdomain's. A company here is both, so a
  // listed domain asks until the owner draws its line.
  for (const entry of rules.allow)
    if (entry.includes("@") && !rules.ask.includes(untagged(entry)))
      draw(entry, [entry], 2)
  return result
}

/** The areas where the owner had eido itself wait for something it would otherwise just do. */
function eidoLines(held: ReadonlySet<string>): GateAccessLine[] {
  const areas = new Set(
    Object.entries(KIND_ACCESS).flatMap(([kind, access]) =>
      access.unasked["eido"] !== undefined && held.has(kind)
        ? [access.area]
        : []
    )
  )
  return [...areas].map((area) => ({
    party: "eido",
    thing: areaThing(area),
    act: 1,
  }))
}

export type FirstRules = {
  rules: GateAccessRules
  /**
   * The to-do changes that did more than their line can say, each with what it did. The owner set
   * every tool apart, and none of that is lost before they sign rules (`decisions/places.ts`).
   */
  carried: CarriedActs
  /** The assistant's tools the owner had switched off. An area cannot say that of one tool. */
  off: ReadonlySet<string>
}

/** What the owner's earlier settings amount to. Throws when those do not verify. */
export function firstRules(db: DatabaseSync): FirstRules {
  const access = oldAssistantAccess(db)
  const held = new Set(
    Object.entries(oldPermissions(db).tiers)
      .filter(([, tier]) => tier === "approval")
      .map(([kind]) => kind)
  )
  const on = (names: readonly string[]) =>
    names.every((name) => enabled(access.tools, name))
  const line = (
    area: AccessArea,
    { see, hide }: Reading,
    act: AccessAct
  ): GateAccessLine => ({
    party: REMOTE,
    thing: areaThing(area),
    see,
    hide: [...hide],
    act,
  })
  // Times and nothing else are the least of "who and when". The tools that list events stay off.
  const calendar = on(READS.calendar)
    ? { see: 80, hide: PRIVATE }
    : on(["calendar_busy"])
      ? { see: 11, hide: ACCESS_HIDES.filter((hide) => hide !== "when") }
      : NOTHING
  const email = emailRules(db, access)
  const todos = todosActs(db, access.tools, held)
  const rules: GateAccessRules = {
    edition: LATEST_EDITION,
    dial: 0,
    groups: email.groups,
    lines: [
      line(
        "todos",
        on(READS.todos) ? { see: 100, hide: PRIVATE } : NOTHING,
        todos.act
      ),
      line("calendar", calendar, on(ASKS.calendar) ? 1 : 0),
      line("email", NOTHING, email.act),
      ...email.lines,
      ...eidoLines(held),
    ],
  }
  return {
    rules,
    carried: new Map([...todos.tools].filter(([, act]) => act > todos.act)),
    off: new Set(
      access.tools.filter((tool) => !tool.enabled).map((tool) => tool.name)
    ),
  }
}
