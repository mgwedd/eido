import {
  ACCESS_AREAS,
  ACCESS_DIAL,
  ACCESS_HIDES,
  areaThing,
  ASSISTANT_SURFACES,
  groupThing,
  itemThing,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
  validateGateAccessSwitchedOn,
} from "@eido/schemas"
import type {
  AccessAct,
  AccessHide,
  GateAccessGroup,
  GateAccessLine,
  GateAccessRules,
  GateAccessValue,
} from "@eido/schemas"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { contextOf } from "../assistant/rules.test-support"
import { ASSISTANT_TOOLS, offeredTools } from "../assistant/tools"
import {
  MAIL_OPS,
  manifest,
  setup,
  signedAccess,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { accessHash, accessLayers, accessState } from "./layers"
import { signedAssistantAccess } from "./old-settings.test-support"
import { switchedOnRoute } from "./routes"

// What the owner is told before a signature: the tools they had switched off that it switches on
// again. Each answer is held against what the assistant is offered once the same rules are signed.

const APPLE = validateConnectorManifest(
  structuredClone(REVIEWED_MANIFESTS["apple-eventkit"])
)
if (!APPLE.ok) throw new Error("no Apple manifest")

/** Every tool the owner could switch off before there were rules: all but the ones newer than them. */
const NEW_TOOLS = ["look", "changes_since", "propose_group", "propose_text"]
const OLD_TOOLS = ASSISTANT_TOOLS.map((tool) => tool.name).filter(
  (name) => !NEW_TOOLS.includes(name)
)
const switchOff = (names: readonly string[]) => ({
  tools: OLD_TOOLS.map((name) => ({ name, enabled: !names.includes(name) })),
})

let s: Setup
beforeAll(() => {
  s = setup([
    APPLE.value,
    manifest("things", THINGS_OPS),
    manifest("gmail", MAIL_OPS),
  ])
})
afterAll(() => {
  s.cleanup()
})

/** Runs a step on the database and takes back all of it. */
async function apart(step: () => Promise<void>): Promise<void> {
  s.db.exec("SAVEPOINT apart")
  try {
    await step()
  } finally {
    s.db.exec("ROLLBACK TO apart; RELEASE apart")
  }
}

async function told(rules: GateAccessRules): Promise<string[]> {
  const value: GateAccessValue = {
    rules,
    replaces: accessHash(accessLayers(s.db)),
  }
  const reply = await switchedOnRoute(
    {
      method: "POST",
      path: "/access/prepare/tools",
      query: new URLSearchParams(),
      headers: { contentType: "application/json" },
      body: () => Promise.resolve({ ok: true, text: JSON.stringify(value) }),
    },
    { db: s.db }
  )
  const checked = validateGateAccessSwitchedOn(reply.body)
  if (!checked.ok) throw new Error(JSON.stringify(reply.body))
  return checked.value.tools
}

function offered(): string[] {
  // Read once for all of the tools: inside a step that is taken back, the gate keeps no answer.
  const state = accessState(s.db)
  return offeredTools(
    s.db,
    ASSISTANT_SURFACES,
    contextOf(s, { access: () => state })
  ).map(({ tool }) => tool.name)
}

const group = (
  id: string,
  kind: GateAccessGroup["kind"],
  match: string[] = []
): GateAccessGroup => ({
  id,
  kind,
  name: id,
  match,
  about: "",
  areas: kind === "topic" ? [...ACCESS_AREAS] : [],
})
const GROUPS = [
  group("garden", "topic"),
  group("nursery", "company", ["greenhouse.example"]),
  group("rowan", "person", ["rowan@example.com"]),
  group("written", "sender", ["written"]),
  group("new", "sender", ["new"]),
]
const rulesOf = (
  lines: Omit<GateAccessLine, "party">[],
  dial = 0
): GateAccessRules => ({
  edition: 1,
  dial,
  groups: GROUPS,
  lines: lines.map((line) => ({ party: "claude", ...line })),
})

/** What a line in any area can be about. */
const things = (area: (typeof ACCESS_AREAS)[number]): string[] => [
  areaThing(area),
  groupThing("garden", { area }),
  itemThing(area, "one"),
]
/** What one can be about where something says who it is from. */
const senders = (area: "email" | "texts"): string[] =>
  ["nursery", "rowan", "written", "new"].flatMap((id) => [
    groupThing(id, { area }),
    groupThing("garden", { area, from: id }),
  ])
const WHEN: AccessHide[] = ["when"]
const LEVELS: readonly {
  see: number
  hide: AccessHide[]
  act: AccessAct
}[] = [
  { see: 0, hide: [...ACCESS_HIDES], act: 0 },
  { see: 0, hide: [...ACCESS_HIDES], act: 1 },
  { see: 0, hide: [...ACCESS_HIDES], act: 2 },
  { see: 5, hide: [], act: 0 },
  { see: 15, hide: [], act: 0 },
  { see: 15, hide: WHEN, act: 1 },
  { see: 25, hide: WHEN, act: 0 },
  { see: 45, hide: [], act: 0 },
  { see: 100, hide: [], act: 2 },
]

describe("invariant: a signature switches on again exactly what the owner was told", () => {
  /** Asks, then signs the same rules, and compares with what the assistant is offered then. */
  async function holds(rules: GateAccessRules, about: string) {
    await apart(async () => {
      const words = await told(rules)
      expect(offered(), about).toEqual([])
      signedAccess(s.db, rules)
      expect(
        offered().filter((name) => OLD_TOOLS.includes(name)),
        about
      ).toEqual(words)
    })
  }

  beforeAll(() => {
    signedAssistantAccess(s.db, switchOff(OLD_TOOLS))
  })

  it("at every setting of the main dial", async () => {
    for (const dial of ACCESS_DIAL.keys())
      await holds(rulesOf([], dial), `dial ${String(dial)}`)
  })

  /** The rules that say one thing about `thing`, at every `step`th level. */
  async function atLevels(thing: string, step: number, from: number) {
    for (const [at, level] of LEVELS.entries()) {
      if (at % step !== from % step) continue
      const line = { thing, ...level }
      await holds(rulesOf([line]), JSON.stringify(line))
      // The same line under a dial that opens the area, where it closes or only asks.
      if (level.act < 2 && level.see < 25)
        await holds(rulesOf([line], 4), JSON.stringify([line, 4]))
    }
  }

  it.each(ACCESS_AREAS)("for every kind of rule in %s", async (area) => {
    for (const [index, thing] of things(area).entries())
      await atLevels(thing, index === 0 ? 1 : 2, index)
  })

  // What a rule is about and how much it says are looked at apart, so each of these meets some of
  // the levels, and all of them together meet each level twice.
  it.each(["email", "texts"] as const)(
    "for a rule about a sender in %s",
    async (area) => {
      for (const [index, thing] of senders(area).entries())
        await atLevels(thing, 4, index)
    }
  )

  it("for a rule in no one area, and for one that says only half", async () => {
    for (const thing of GROUPS.map(({ id }) => groupThing(id)))
      for (const line of [
        { thing, see: 100, hide: [] },
        { thing, act: 1 as const },
      ])
        await holds(rulesOf([line]), JSON.stringify(line))
  })
})

describe("what the owner is told a signature switches on again", () => {
  const TODOS_READ = [
    "things_list",
    "things_due",
    "reminders_list",
    "things_todo",
    "things_projects",
    "things_areas_tags",
  ]
  const STATUS = ["approvals_waiting", "proposal_status", "connector_health"]
  const all = (rules: GateAccessRules) =>
    told(rules).then((names) =>
      names.filter((name) => !STATUS.includes(name)).sort()
    )
  beforeAll(() => {
    signedAssistantAccess(s.db, switchOff(OLD_TOOLS))
  })

  it("names what one topic in to-dos brings back", async () => {
    expect(
      await all(
        rulesOf([
          {
            thing: groupThing("garden", { area: "todos" }),
            see: 100,
            hide: [],
          },
        ])
      )
    ).toEqual(expect.arrayContaining([...TODOS_READ].sort()))
  })

  it("names what letting the assistant only ask brings back, lists it needs included", async () => {
    const names = await all(rulesOf([{ thing: areaThing("todos"), act: 1 }]))
    expect(names).toEqual(
      [
        "reminders_list",
        "things_projects",
        "propose_things_todo",
        "propose_things_schedule",
        "propose_things_complete",
        "propose_things_update",
        "propose_things_cancel",
        "propose_things_project",
        "propose_reminder",
        "propose_reminder_complete",
        "propose_routine",
      ].sort()
    )
  })

  it("leaves out what stays off", async () => {
    // Busy times are nothing but dates, which this hides.
    const calendar = await all(
      rulesOf([{ thing: areaThing("calendar"), see: 25, hide: WHEN }])
    )
    expect(calendar).toContain("calendar_events")
    expect(calendar).not.toContain("calendar_busy")
    // A rule about one company opens an answer from its mail, and who of it is owed a reply.
    const nursery = await all(
      rulesOf([{ thing: groupThing("nursery"), see: 100, hide: [] }])
    )
    expect(nursery).toEqual(["ask_local", "reply_tracking"])
  })

  it("names each tool that was off, and none that was on", async () => {
    for (const name of OLD_TOOLS)
      await apart(async () => {
        signedAssistantAccess(s.db, switchOff([name]))
        expect(await told(rulesOf([], 5))).toEqual([name])
      })
    await apart(async () => {
      signedAssistantAccess(s.db, switchOff([]))
      expect(await told(rulesOf([], 5))).toEqual([])
    })
  })

  it("counts an app that is not on yet, whose tools come with it later", async () => {
    await apart(async () => {
      s.db.exec("UPDATE connectors SET enabled = 0 WHERE name = 'things'")
      const rules = rulesOf([], 5)
      expect(await told(rules)).toContain("things_list")
      signedAccess(s.db, rules)
      expect(offered()).not.toContain("things_list")
      s.db.exec("UPDATE connectors SET enabled = 1 WHERE name = 'things'")
      expect(offered()).toContain("things_list")
    })
  })
})
