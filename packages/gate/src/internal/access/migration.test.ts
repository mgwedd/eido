import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  ASSISTANT_SURFACES,
  INTENT_KINDS,
  REVIEWED_MANIFESTS,
  takeOffers,
  validateConnectorManifest,
} from "@eido/schemas"
import type { Intent } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CONTROL_DB_FILE, gateConfig, runGate } from "../../main"
import { createAssistantServer } from "../assistant/mcp"
import { contextOf, keyed, workOf } from "../assistant/rules.test-support"
import { offeredTools } from "../assistant/tools"
import { verifyChain } from "../audit"
import {
  attachControlCheckpoint,
  MemoryControlStore,
} from "../control-checkpoint"
import type { ControlCheckpoint } from "../control-checkpoint"
import { openControlDb } from "../control-db"
import type { GateRequest, Reply } from "../http"
import { expireAllClosed, partyOf, propose } from "../intents"
import { mailsSentUnasked } from "../mail-unasked"
import { loadPolicy } from "../policy"
import {
  MAIL_OPS,
  manifest,
  sample,
  setup,
  signedAccess,
  socketAddress,
  THINGS_OPS,
  WEBAUTHN,
} from "../test-fixtures"
import { BEFORE_RULES, fields, isFields } from "./before-rules.test-support"
import type { Fields } from "./before-rules.test-support"
import { accessHash, accessLayers, accessState, closeAccess } from "./layers"
import { signedAssistantAccess } from "./old-settings.test-support"

// The day an owner's Mac gets the access rules. The database in fixtures/access was made by the
// gate as it was the commit before them (its hashes and signatures are made again here, from the
// texts that gate hashed), and so was the list of what each party could do with it:
// Things tools of every approval mode, one of them off, email rules signed and then changed,
// questions and reply tracking on, a kind that eido itself had to ask about, and three changes
// that wait. Here the same calls are made of this gate.

const listOf = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : []

const { sql: SQL, record: RECORD, file: BEFORE } = BEFORE_RULES
const DATA = fields(BEFORE["data"])
const CORE = fields(BEFORE["core"])
const CALLS = listOf(BEFORE["claude"]).map((call) => {
  const { tool, args, before } = fields(call)
  return { tool: String(tool), args: fields(args), before }
})
const OWN = Object.entries(fields(BEFORE["eido"])).map(([name, before]) => {
  const kind = INTENT_KINDS.find((known) => known === name)
  if (kind === undefined) throw new Error(`no kind ${name}`)
  return { kind, before }
})

const checkedApple = validateConnectorManifest(
  structuredClone(REVIEWED_MANIFESTS["apple-eventkit"])
)
if (!checkedApple.ok) throw new Error("no Apple manifest")
const APPLE = checkedApple.value

let dir: string
let db: DatabaseSync
let guard: ControlCheckpoint
let store: MemoryControlStore

/** The old database as a file, as the update finds it. */
function oldDatabase(path: string): void {
  const old = new DatabaseSync(path)
  old.exec(SQL)
  old.close()
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date"],
    now: Date.parse(String(BEFORE["now"])),
  })
  dir = mkdtempSync(join(tmpdir(), "eido-migration-"))
  const path = join(dir, CONTROL_DB_FILE)
  oldDatabase(path)
  store = new MemoryControlStore()
  store.value = RECORD
  db = openControlDb(path)
  guard = attachControlCheckpoint(db, { store })
})
afterEach(() => {
  guard.close()
  if (db.isOpen) db.close()
  rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

const policyNow = () =>
  loadPolicy(db, {
    dataDir: "/nonexistent",
    ownerAddresses: ["owner@example.com"],
    allowedRoots: ["notes"],
  }).policy

const dataPlane = (request: GateRequest): Reply => {
  const found = DATA[request.path]
  return found === undefined
    ? { status: 404, body: { code: "not_found", message: "not found" } }
    : { status: 200, body: found }
}

const newest = () =>
  db.prepare("SELECT rowid, tier FROM intents ORDER BY rowid DESC").get()

function assistant(party = "claude") {
  const context = contextOf(
    { db, policy: policyNow() },
    {
      party,
      dataPlane,
      work: workOf((job) => Promise.resolve(CORE[job.kind])),
      execute: () => Promise.resolve(undefined),
      mailSenders: () =>
        Promise.resolve([{ connector: "gmail", address: "owner@example.com" }]),
    }
  )
  const offers = () => offeredTools(db, ASSISTANT_SURFACES, context)
  const server = createAssistantServer({ offers, context: () => context }, () =>
    Date.now()
  )
  return { offers, server }
}

/** "not offered", what was read, or whether what was proposed runs or waits. */
async function claude(tool: string, args: Fields): Promise<unknown> {
  const { offers, server } = assistant()
  if (!offers().some((offer) => offer.tool.name === tool)) return "not offered"
  const last = newest()?.["rowid"]
  const reply = await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: tool, arguments: keyed(tool, args) },
  })
  const row = newest()
  if (row !== undefined && row["rowid"] !== last)
    return row["tier"] === "auto" ? "runs" : "waits"
  if (reply === undefined || !("result" in reply))
    throw new Error(`${tool} gave no result`)
  const { content, isError } = fields(reply.result)
  if (isError === true) return "refused"
  const [first] = listOf(content)
  return JSON.parse(String(fields(first)["text"]))
}

function eido(kind: Intent["kind"]): string {
  const result = propose(db, policyNow(), {
    intent: sample(kind),
    origin: "reactive",
  })
  return !result.ok ? "refused" : result.tier === "auto" ? "runs" : "waits"
}

const FREEDOM = ["not offered", "refused", "waits", "runs"]
/** Every piece of text, number and answer in a reply, with where it stands. */
const leaves = (value: unknown, at = ""): string[] =>
  Array.isArray(value)
    ? value.flatMap((one, i) => leaves(one, `${at}/${String(i)}`))
    : isFields(value)
      ? Object.entries(value).flatMap(([key, one]) =>
          leaves(one, `${at}/${key}`)
        )
      : [`${at}=${JSON.stringify(value)}`]

/**
 * What the update changes. It narrows, because the rules have no place that means the same (ADR 0023,
 * section 7). Everything else is what it was.
 */
const CHANGED: Readonly<Record<string, (before: unknown) => unknown>> = {
  // eido's own step about a mail is in a part that is closed.
  approvals_waiting: (before) => {
    const byKind = { ...fields(fields(before)["byKind"]) }
    delete byKind["email.trash"]
    return { ...fields(before), waiting: 2, byKind }
  },
  // How many to-dos it holds would count those that are private.
  things_projects: (before) => ({
    ...fields(before),
    projects: listOf(fields(before)["projects"]).map((project) => {
      const rest = { ...fields(project) }
      delete rest["todos"]
      return rest
    }),
  }),
  // Both draw on mail, which stays closed until the owner's own rules open it.
  reply_tracking: () => "not offered",
  ask_local: () => "not offered",
  // One tool that changes to-dos was off, and reminders have no setting of their own any more.
  propose_reminder: () => "not offered",
  propose_reminder_complete: () => "not offered",
  // It says since whether core answers (ADR 0018), and what waits, as approvals_waiting did.
  connector_health: (before) =>
    isFields(before) ? { ...before, core: "away", waiting: 2 } : before,
  // Contact details are hidden, and a street address is one.
  calendar_events: (before): unknown =>
    JSON.parse(
      JSON.stringify(before).replaceAll('"12 Garden Street"', '"[hidden]"')
    ),
}

/**
 * What eido can do since the recording, as the update shows it: a connector there was none of, off
 * and not set up. Anything else about it, on or read from, fails here.
 */
const SINCE: Readonly<Record<string, (recorded: unknown) => unknown>> = {
  connector_health: (recorded) => ({
    // Listed after the three that are set up, by name.
    connectors: [
      ...listOf(fields(recorded)["connectors"]).slice(0, 3),
      { name: "messages", enabled: false, health: "not_set_up" },
      ...listOf(fields(recorded)["connectors"]).slice(3),
    ],
  }),
}

describe("invariant: the update opens nothing for anyone", () => {
  it.each(CALLS)(
    "claude: $tool $args",
    async ({ tool, args, before: recorded }) => {
      expect(guard.denied()).toBeUndefined()
      const before = SINCE[tool]?.(recorded) ?? recorded
      const after = await claude(tool, args)
      if (typeof before === "string") {
        expect(FREEDOM).toContain(after)
        expect(FREEDOM.indexOf(String(after))).toBeLessThanOrEqual(
          FREEDOM.indexOf(before)
        )
      } else if (after !== "not offered")
        expect([...leaves(before), ...leaves(CHANGED[tool]?.(before))]).toEqual(
          expect.arrayContaining(leaves(after))
        )
      expect(after).toEqual(CHANGED[tool]?.(before) ?? before)
    }
  )

  it.each(OWN)("eido: $kind", ({ kind, before }) => {
    // The owner had eido ask before it archives. Rules speak of an area, so it asks about all mail.
    const mail = ["email.draft", "email.label", "email.markRead"]
    expect(eido(kind)).toBe(mail.includes(kind) ? "waits" : before)
    expect(["runs", "waits"]).toContain(before)
  })

  it("lists no tool that was not on, and gives a stranger nothing", () => {
    const were = new Set(
      CALLS.flatMap(({ tool, before }) =>
        before === "not offered" ? [] : [tool]
      )
    )
    const names = assistant()
      .offers()
      .map(({ tool }) => tool.name)
    expect(names).toContain("propose_things_todo")
    // These give nothing but what became of the party's own proposals, or pass on to the tools that
    // were on.
    expect(names.filter((name) => !were.has(name)).sort()).toEqual([
      "email_replies",
      "proposal_status",
      "propose_group",
    ])
    expect(
      assistant("somebody")
        .offers()
        .filter(({ tool }) => tool.areas !== "status")
    ).toEqual([])
  })
})

describe("what the owner had set", () => {
  it("still lets the Things changes run that ran unasked, and no other", async () => {
    const runs = CALLS.filter(
      ({ tool, before }) =>
        tool.startsWith("propose_things") && before === "runs"
    )
    expect(new Set(runs.map(({ tool }) => tool))).toEqual(
      new Set(["propose_things_todo", "propose_things_complete"])
    )
    for (const { tool, args } of runs)
      expect(await claude(tool, args)).toBe("runs")
    expect(Object.fromEntries(accessState(db).carried ?? [])).toEqual({
      "things.add_todo": 2,
      "things.schedule_todo": 1,
      "things.complete_todo": 2,
      "things.update_todo": 1,
      "things.add_project": 1,
    })
  })

  it("leaves what waits, and whose it is, until the owner closes its area", () => {
    const waiting = () =>
      db
        .prepare("SELECT id, kind FROM intents WHERE state = 'pending'")
        .all()
        .map((row) => [row["kind"], partyOf(db, String(row["id"]))])
        .sort()
    const all = [
      ["email.send", "claude"],
      ["email.trash", "eido"],
      ["things.update_todo", "claude"],
    ]
    expect(waiting()).toEqual(all)
    expect(expireAllClosed(db)).toBe(0)
    expect(waiting()).toEqual(all)
    const layers = accessLayers(db)
    const rules = layers[0]
    if (rules === undefined) throw new Error("no rules")
    closeAccess(db, {
      rules: {
        ...rules,
        lines: rules.lines.map((line) =>
          line.party === "claude" ? { ...line, act: 0 } : line
        ),
        // The to-do line lets nothing be done as it is, so this is what stops the Things tools.
        linesOnly: true,
      },
      replaces: accessHash(layers),
    })
    expireAllClosed(db)
    expect(waiting()).toEqual([["email.trash", "eido"]])
  })

  it("keeps the record and the log as they were, and counts no email that went unasked", () => {
    expect(accessState(db)).toMatchObject({
      verified: true,
      chosen: false,
      carriedOver: true,
    })
    expect(store.value).toBe(RECORD)
    expect(verifyChain(db)).toMatchObject({ ok: true })
    // Nothing was ever sent in this database: the gate stopped before the email went.
    expect(mailsSentUnasked(db)).toEqual([])
  })
})

describe("a tool the owner had switched off", () => {
  /** Every tool the assistant had before there were rules. */
  const OLD_TOOLS = [
    "approvals_waiting",
    "connector_health",
    "reply_tracking",
    "ask_local",
    "things_list",
    "things_due",
    "calendar_busy",
    "reminders_list",
    "things_todo",
    "things_projects",
    "things_areas_tags",
    "calendar_events",
    "calendar_list",
    "propose_email",
    "propose_things_todo",
    "propose_things_schedule",
    "propose_things_complete",
    "propose_things_update",
    "propose_things_cancel",
    "propose_things_project",
    "propose_reminder",
    "propose_reminder_complete",
    "propose_calendar_event",
    "propose_calendar_event_update",
  ]
  /** The two that read mail, which stays closed whatever their switch said. */
  const MAIL = ["reply_tracking", "ask_local"]

  it.each(OLD_TOOLS)(
    "invariant: %s stays off until the owner signs rules, and nothing but that brings it back",
    (name) => {
      const s = setup([
        APPLE,
        manifest("things", THINGS_OPS),
        manifest("gmail", MAIL_OPS),
      ])
      const context = contextOf(s)
      const offered = () =>
        offeredTools(s.db, ASSISTANT_SURFACES, context).some(
          ({ tool }) => tool.name === name
        )
      const table = (enabled: boolean) => {
        signedAssistantAccess(s.db, {
          tools: OLD_TOOLS.map((one) => ({
            name: one,
            enabled: one === name ? enabled : true,
          })),
        })
      }
      table(true)
      expect(offered()).toBe(!MAIL.includes(name))
      table(false)
      expect(offered()).toBe(false)
      const layers = accessLayers(s.db)
      const [rules] = layers
      if (rules === undefined) throw new Error("no rules")
      closeAccess(s.db, {
        rules: takeOffers(rules, false, ["eido", "claude"], new Set()),
        replaces: accessHash(layers),
      })
      expect(offered()).toBe(false)
      signedAccess(s.db, { dial: 5 })
      expect(offered()).toBe(true)
      s.cleanup()
    }
  )
})

describe("an owner whose assistant had busy times and no other part of the calendar", () => {
  it("invariant: keeps exactly that, until they sign rules", async () => {
    const s = setup([APPLE])
    signedAssistantAccess(s.db, {
      tools: [
        { name: "calendar_events", enabled: false },
        { name: "calendar_list", enabled: false },
      ],
    })
    const start = new Date(Date.now() + 3_600_000).toISOString()
    const end = new Date(Date.now() + 7_200_000).toISOString()
    const context = contextOf(s, {
      dataPlane: ({ path }) => ({
        status: 200,
        body:
          path === "/apple/calendars"
            ? { calendars: [{ id: "c1", title: "Work", writable: true }] }
            : {
                events: [
                  {
                    id: "e1",
                    calendarId: "c1",
                    title: "Water the garden",
                    start,
                    end,
                    allDay: false,
                    location: null,
                    notes: null,
                    hasAttendees: true,
                    recurring: false,
                    modifiedAt: null,
                  },
                ],
              },
      }),
    })
    const calendar = offeredTools(s.db, ASSISTANT_SURFACES, context).filter(
      ({ tool }) => tool.areas.includes("calendar") && tool.readOnly
    )
    expect(calendar.map(({ tool }) => tool.name)).toEqual(["calendar_busy"])
    expect(await calendar[0]?.tool.run({}, context)).toMatchObject({
      outcome: "ok",
      value: { busy: [{ start, end }] },
    })
    s.cleanup()
  })
})

describe("going back to an older eido", () => {
  it("is refused at the start, in words that say what to do, and changes nothing", async () => {
    guard.close()
    const version = Number(
      db.prepare("PRAGMA user_version").get()?.["user_version"]
    )
    db.close()
    const dataDir = join(dir, "gate")
    mkdirSync(dataDir)
    const path = join(dataDir, CONTROL_DB_FILE)
    oldDatabase(path)
    openControlDb(path).close()
    // To an eido that knows one step less, this file looks as one from a step ahead does to ours.
    const ahead = new DatabaseSync(path)
    ahead.exec(`PRAGMA user_version = ${String(version + 1)}`)
    ahead.close()
    const before = readFileSync(path)
    await expect(
      runGate(
        gateConfig({
          EIDO_GATE_DATA_DIR: dataDir,
          EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
          EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
          EIDO_GATE_SOCKET: socketAddress(dir, "gate.sock"),
          EIDO_GATE_CONTROL_SOCKET: socketAddress(dir, "control.sock"),
        })
      )
    ).rejects.toThrow(
      `the control database is from a newer eido (version ${String(version + 1)}, this one knows ${String(version)}): update eido, or restore the backup from before the update`
    )
    expect(readFileSync(path).equals(before)).toBe(true)
  })
})
