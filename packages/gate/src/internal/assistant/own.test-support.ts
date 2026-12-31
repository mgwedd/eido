import {
  ACCESS_AREAS,
  ASSISTANT_SURFACES,
  isApart,
  maskedText,
  maskText,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
} from "@eido/schemas"
import type {
  AccessHide,
  GateAccessGroup,
  GateThingsTodoItem,
  KnownPerson,
} from "@eido/schemas"
import { append } from "../audit"
import { APPLE_CONNECTOR } from "../apple/apple-routes"
import type { Reply } from "../http"
import { editIntent, transition } from "../intents"
import { resolveUnknownOutcome } from "../resolve-unknown"
import { fakePeople } from "../stand-ins/reader.test-support"
import type { ReaderPeople } from "../stand-ins/types"
import { setup, signedAccess } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { createAssistantServer } from "./mcp"
import {
  changesAnswer,
  contextOf,
  keyed,
  lookAnswer,
  threadOf,
  workOf,
} from "./rules.test-support"
import type { CoreItem } from "./rules.test-support"
import { offeredTools } from "./tools"
import type { WorkJob } from "./work"

// A Mac whose apps do what an approved proposal says: a to-do that was proposed is in Things, an
// event in the calendar, and an email in the mail that core reads. Everybody in it is made up.

export const NOW = Date.parse("2026-12-24T10:00:00.000Z")
export const DANA = { address: "dana@yard.example", name: "Dana Whitlock" }
const DIRK = { address: "dirk@yard.example", name: "Dirk Whitby" }
export const KNOWN: readonly KnownPerson[] = [
  DANA,
  { address: "avery@blueheron.example", name: "Avery Quinn" },
]
/** What stands for Dana and for Avery. */
export const D = "[Person KQR13]"
export const A = "[Person KQR21]"

function reviewed(name: string) {
  const checked = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS[name])
  )
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

type Item = GateThingsTodoItem
type Args = Record<string, unknown>
type Result = {
  isError?: true
  content: { text: string }[]
  structuredContent?: Record<string, unknown>
}

const todo = (id: string, extra: Partial<Item>): Item => ({
  id,
  name: "",
  status: "open",
  notes: "",
  tags: [],
  area: null,
  project: null,
  dueDate: null,
  activationDate: null,
  modificationDate: null,
  creationDate: null,
  ...extra,
})

/** How many days before now that was, and none for one without a date. */
const daysBefore = (when?: string): number =>
  when === undefined
    ? 0
    : Math.max(0, Math.round((NOW - Date.parse(when)) / 86_400_000))

type Mail = {
  /** Whom it is from, or for one the owner sent, whom it went to. */
  from: KnownPerson
  subject: string
  body: string
  id: string
  sent?: true
  /** Who else its headers name. */
  names?: string[]
  /** Its date, where core gives one. */
  when?: string
  /** Core left a name in it that somebody else called a password. */
  left?: true
}

export type MacOptions = {
  /** What is hidden, in every area. */
  hide?: AccessHide[]
  groups?: GateAccessGroup[]
  people?: () => Promise<ReaderPeople | undefined>
  /** The most the party may do on its own. */
  act?: 1 | 2
}

export function mac({ hide = [], groups = [], people, act = 1 }: MacOptions) {
  const s: Setup = setup(["gmail", "things", APPLE_CONNECTOR].map(reviewed))
  const known = fakePeople(KNOWN)
  const rule = (hide: AccessHide[], see = 100) =>
    signedAccess(s.db, {
      groups,
      lines: ACCESS_AREAS.map((area) => ({
        party: "claude",
        thing: `area:${area}`,
        see,
        hide,
        act,
      })),
    })
  rule(hide)
  const todos: Item[] = []
  const projects: Record<string, unknown>[] = []
  const reminders: Record<string, unknown>[] = []
  const events: Record<string, unknown>[] = []
  const mails: Mail[] = []
  let made = 0
  const textOf = (args: Args, key: string) => {
    const value = args[key]
    return typeof value === "string" ? value : ""
  }

  /** What the app does with a proposal, and the id it gives back. */
  const run = (kind: string, args: Args): string | null => {
    const id = `item-${String(++made)}`
    const field = (key: string, as = key) =>
      typeof args[key] === "string" ? { [as]: args[key] } : {}
    const tags = Array.isArray(args["tags"])
      ? { tags: args["tags"].map(String) }
      : {}
    switch (kind) {
      case "things.add_todo":
        todos.push(
          todo(id, { ...field("title", "name"), ...field("notes"), ...tags })
        )
        return id
      case "things.update_todo": {
        const item = todos.find((one) => one.id === args["id"])
        if (item === undefined) throw new Error("no such to-do")
        Object.assign(item, field("title", "name"), field("notes"), tags)
        return item.id
      }
      case "things.add_project":
        projects.push({
          id,
          name: args["title"],
          area: null,
          status: "open",
          headings: [],
          todoCount: 0,
          notes: args["notes"] ?? "",
          dueDate: null,
          activationDate: null,
          tags: [],
        })
        return id
      case "apple.reminder_create":
        reminders.push({
          id,
          listId: "l1",
          title: args["title"],
          notes: args["notes"] ?? null,
          due: null,
          completed: false,
          completedAt: null,
          modifiedAt: null,
        })
        return id
      case "apple.event_create":
        events.push({
          id,
          calendarId: "c1",
          title: args["title"],
          start: args["start"],
          end: args["end"],
          allDay: false,
          location: args["location"] ?? null,
          notes: args["notes"] ?? null,
          hasAttendees: false,
          recurring: false,
          modifiedAt: "2026-12-24T09:00:00.000Z",
        })
        return id
      case "apple.event_update": {
        const event = events.find((one) => one["id"] === args["id"])
        if (event === undefined) throw new Error("no such event")
        Object.assign(event, field("title"), field("location"), field("start"))
        return String(event["id"])
      }
      case "email.send": {
        const to = Array.isArray(args["to"]) ? String(args["to"][0]) : ""
        mails.push({
          id,
          from: [...KNOWN, DIRK].find(({ address }) => address === to) ?? {
            address: to,
            name: "Cy Reyes",
          },
          subject: textOf(args, "subject"),
          body: textOf(args, "body"),
          sent: true,
        })
        return id
      }
      default:
        throw new Error(kind)
    }
  }

  const intent = (id: string) => {
    const row = s.db.prepare("SELECT * FROM intents WHERE id = ?").get(id)
    const payload = JSON.parse(String(row?.["payload_json"])) as {
      kind: string
      args: Args
    }
    return payload
  }
  /** The write is under way, and nobody has heard of it since. */
  const start = (id: string) => {
    if (
      s.db.prepare("SELECT state FROM intents WHERE id = ?").get(id)?.[
        "state"
      ] === "pending"
    )
      transition(s.db, id, "approved", "approver")
    s.db
      .prepare(
        "INSERT INTO execution_attempts (intent_id, direction, started_at) VALUES (?, 'execute', ?)"
      )
      .run(id, new Date(NOW).toISOString())
  }
  const audited = (id: string, action: "execute" | "undo") =>
    append(s.db, {
      actor: "executor",
      action,
      target: id,
      detailHash: "0".repeat(64),
    }).seq
  const finish = (id: string, ref: string | null) => {
    s.db
      .prepare(
        "INSERT INTO executions (intent_id, upstream_ref, result, inverse_op, audit_seq) VALUES (?, ?, '{}', NULL, ?)"
      )
      .run(id, ref, audited(id, "execute"))
    transition(s.db, id, "executed", "executor")
  }
  const carryOut = (id: string) => {
    start(id)
    const { kind, args } = intent(id)
    finish(id, run(kind, args))
  }

  const namesOn = ({ from, names = [] }: Mail) => [
    ...(from.name === undefined ? [] : [from.name]),
    ...names,
  ]
  const core = (): CoreItem[] =>
    mails.map((mail) => {
      const { id, from, subject, body, sent, when, left } = mail
      return {
        fact: {
          id,
          addresses: [from.address ?? ""],
          senderKinds: [],
          matches: { topics: [], unjudged: [] },
          sensitive: false,
          length: body.length,
          titled: subject,
        },
        text: {
          who: from.name ?? from.address ?? "",
          names: namesOn(mail),
          people: [
            {
              address: from.address ?? "",
              ...(from.name === undefined ? {} : { name: from.name }),
              who: true,
            },
          ],
          about: subject,
          text: body,
          // Core takes what a mail quotes off before the model reads it.
          summary: `${from.name ?? ""} writes: ${body.split(/\n>/u)[0] ?? ""}`,
          ...(sent === undefined ? {} : { sent }),
          ...(when === undefined ? {} : { when }),
          ...(left === undefined ? {} : { left }),
        },
      }
    })
  /**
   * A model that reads what core gives it, says all of it, and repeats the question. Where people
   * are hidden, core has taken out whoever is on the item before that.
   */
  const answer = (job: Extract<WorkJob, { kind: "ask" }>) => {
    const facts = { matches: { topics: [], unjudged: [] }, sensitive: false }
    const found = [
      ...todos.map(({ id, name, creationDate, modificationDate }) => ({
        area: "todos" as const,
        id,
        titled: name,
        addresses: [],
        names: [],
        changed: modificationDate ?? creationDate ?? undefined,
      })),
      ...events.map(({ id, title, modifiedAt }) => ({
        area: "calendar" as const,
        id: String(id),
        titled: String(title),
        addresses: [],
        names: [],
        changed: String(modifiedAt),
      })),
      ...mails.map((mail) => ({
        area: "email" as const,
        id: mail.id,
        titled: mail.subject,
        addresses: [mail.from.address ?? ""],
        names: namesOn(mail),
        changed: mail.when,
      })),
    ].filter((one) => leaky || !isApart(job.apart, one))
    const read = found.map(({ titled, names }) =>
      maskedText(maskText(titled, { hide, names, terms: {} }))
    )
    return found.length === 0
      ? { status: "no_match", answer: "", used: [] }
      : {
          status: "answered",
          answer: `${job.question} ${read.join(". ")}`,
          used: found.map(({ area, id, titled, addresses, changed }) => ({
            area,
            id,
            titled,
            addresses,
            ...facts,
            ...(changed === undefined ? {} : { changed }),
            senderKinds: [],
            length: 9_000,
          })),
        }
  }
  let leaky = false
  /** Done once, just before core answers the next job of this kind. */
  let midway: { kind: WorkJob["kind"]; act: () => void } | undefined

  const proposed: string[] = []
  /** Every job core was given. */
  const jobs: WorkJob[] = []
  const work = workOf((job) => {
    jobs.push(job)
    if (midway?.kind === job.kind) {
      const { act } = midway
      midway = undefined
      act()
    }
    return Promise.resolve(
      job.kind === "ask"
        ? answer(job)
        : job.kind === "reply_tracking"
          ? {
              owed: { count: mails.length, oldestDays: 1 },
              waiting: { count: 0, oldestDays: null },
              threads: mails.map(({ from, subject, when }) =>
                threadOf({
                  counterparty: from.name ?? null,
                  person: { ...from, address: from.address ?? "" },
                  subject,
                  titled: subject,
                  days: daysBefore(when),
                })
              ),
            }
          : job.kind === "changes"
            ? changesAnswer(core(), todos, job)
            : lookAnswer(core(), job)
    )
  })
  const bodies = (path: string): unknown =>
    path === "/things/projects"
      ? { projects }
      : path === "/things/areas"
        ? { areas: [] }
        : path.startsWith("/things/lists/")
          ? { items: todos }
          : path === "/apple/calendars"
            ? { calendars: [{ id: "c1", title: "Home", writable: true }] }
            : path === "/apple/events"
              ? { events }
              : path === "/apple/reminder-lists"
                ? { calendars: [{ id: "l1", title: "Home", writable: true }] }
                : path === "/apple/reminders"
                  ? { reminders }
                  : todos.find(({ id }) => path === `/things/items/${id}`)

  const call = async (name: string, args: Args = {}): Promise<Result> => {
    const context = contextOf(s, {
      now: () => NOW,
      mailSenders: () =>
        Promise.resolve([
          { connector: "gmail", address: "owner@example.invalid" },
        ]),
      dataPlane: ({ path }): Reply => {
        const body = bodies(path)
        return body === undefined
          ? { status: 404, body: { code: "not_found", message: "not found" } }
          : { status: 200, body }
      },
      work,
      execute: (id) => {
        carryOut(id)
        return Promise.resolve()
      },
    })
    const reply = await createAssistantServer({
      offers: () => offeredTools(s.db, ASSISTANT_SURFACES, context),
      context: () => context,
      people: people ?? (() => Promise.resolve(known)),
    }).handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: keyed(name, args) },
    })
    if (reply === undefined || !("result" in reply))
      throw new Error(JSON.stringify(reply))
    const result = reply.result as Result
    const id = result.structuredContent?.["proposalId"]
    if (typeof id === "string") proposed.push(id)
    return result
  }
  const propose = async (name: string, args: Args): Promise<string> => {
    const result = await call(name, args)
    const { structuredContent, content } = result
    if (structuredContent === undefined) throw new Error(content[0]?.text)
    return String(structuredContent["proposalId"])
  }

  /** Answers a test wants to look at. */
  const said: string[] = []
  return {
    s,
    known,
    rule,
    said,
    say: (result: Result) => {
      said.push(JSON.stringify(result))
    },
    see: (see: number) => {
      rule(hide, see)
    },
    todos,
    projects,
    events,
    reminders,
    mails,
    jobs,
    call,
    propose,
    intent,
    /** Proposes it, and the owner approves it. */
    done: async (name: string, args: Args) => {
      const id = await propose(name, args)
      carryOut(id)
      return id
    },
    /** The write happened, and eido was not told of it. */
    unknown: (id: string) => {
      start(id)
      const { kind, args } = intent(id)
      run(kind, args)
    },
    /** It wrote what it could and then the app refused the rest, so the change failed. */
    failed: (id: string) => {
      start(id)
      const { kind, args } = intent(id)
      run(kind, args)
      transition(s.db, id, "failed", "executor", "things_unavailable")
    },
    /** The owner says what became of a change that eido never heard of again. */
    settled: (id: string, happened: boolean) => {
      if (!resolveUnknownOutcome(s.db, id, happened).ok)
        throw new Error("it is not unknown")
    },
    /** The write happened, and what was stored had been altered when its answer came. */
    altered: (id: string) => {
      start(id)
      const { kind, args } = intent(id)
      run(kind, args)
      s.db
        .prepare(
          "UPDATE intents SET payload_json = replace(payload_json, 'Call', 'Ring') WHERE id = ?"
        )
        .run(id)
      transition(s.db, id, "failed", "executor", "changed_during_execution")
    },
    start,
    carryOut,
    /** The owner changes it before they approve it. */
    edited: (id: string, args: Args): string => {
      const { kind, ...rest } = intent(id)
      const changed = editIntent(
        s.db,
        s.policy,
        id,
        { ...rest, kind, args: { ...rest.args, ...args } },
        "approver"
      )
      if (!changed.ok) throw new Error(changed.code)
      return changed.intentId
    },
    /** The owner takes it back; `kept` is what eido left, since they had changed it. */
    undone: (id: string, before: Partial<Item>, kept: string[] = []) => {
      const item = todos.find((one) => one.id === intent(id).args["id"])
      if (item !== undefined) Object.assign(item, before)
      s.db
        .prepare(
          "INSERT INTO execution_undos (intent_id, upstream_ref, result, audit_seq) VALUES (?, NULL, ?, ?)"
        )
        .run(id, JSON.stringify({ notPutBack: kept }), audited(id, "undo"))
    },
    owned: (id: string, extra: Partial<Item>) => {
      todos.push(todo(id, extra))
    },
    during: (kind: WorkJob["kind"], act: () => void) => {
      midway = { kind, act }
    },
    /** The owner makes the newest event repeat: each time it is on has an id of its own. */
    repeated: () => {
      const event = events.at(-1)
      if (event === undefined) throw new Error("no event")
      const id = String(event["id"])
      const on = (day: string) => ({
        ...event,
        id: `recurrence:${id}:2026-12-${day}T12:00:00Z`,
        start: `2026-12-${day}T12:00:00Z`,
        end: `2026-12-${day}T13:00:00Z`,
        recurring: true,
      })
      events.splice(-1, 1, on("26"), on("27"))
    },
    /** Core does not leave out what it was told to. */
    leak: () => {
      leaky = true
    },
    /** Everything the party can read, as one text, without what is another every time. */
    everything: async (question = "What is there?") => {
      const calls: [string, Args][] = [
        ["things_list", { list: "Inbox" }],
        ...todos.map(({ id }): [string, Args] => ["things_todo", { id }]),
        ["things_projects", {}],
        ["reminders_list", {}],
        ["calendar_events", { days: 14 }],
        ["look", { area: "email", limit: 20 }],
        ["changes_since", {}],
        ["reply_tracking", {}],
        ["ask_local", { question }],
        ["approvals_waiting", {}],
        ...(proposed.length === 0
          ? []
          : [["proposal_status", { proposalIds: proposed }] as [string, Args]]),
      ]
      const out: string[] = []
      for (const [name, args] of calls) {
        const { structuredContent, content } = await call(name, args)
        const items = structuredContent?.["items"]
        if (name === "changes_since" && items === undefined)
          throw new Error(content[0]?.text)
        // Those without a date come in the order of their refs, which are others on every Mac.
        if (name === "changes_since" && Array.isArray(items)) {
          for (const item of items as Args[]) item["ref"] = "one"
          items.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))
        }
        out.push(
          `${name} ${JSON.stringify(structuredContent ?? content[0]?.text)}`
        )
      }
      return out
        .join("\n")
        .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "id")
        .replace(/"bookmark":"[^"]+"/g, '"bookmark":"one"')
        .replace(/"oldestAt":"[^"]+"/g, '"oldestAt":"then"')
        .replace(/"lapsesAt":"[^"]+"/g, '"lapsesAt":"later"')
    },
  }
}
export type Mac = ReturnType<typeof mac>
