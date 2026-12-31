import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ASSISTANT_SURFACES,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
  validateGateAssistantChanges,
  validateGateAssistantWorkPoll,
} from "@eido/schemas"
import type {
  AccessHide,
  AssistantSurface,
  GateAccessGroup,
  GateAccessLine,
  GateAccessRules,
  GateAssistantChanges,
  GateAssistantLookTexts,
} from "@eido/schemas"
import { accessHash, accessState, closeAccess } from "../access/layers"
import { APPLE_CONNECTOR } from "../apple/apple-routes"
import type { GateRequest, Reply } from "../http"
import {
  auditRows,
  loggedText,
  manifest,
  setup,
  signedAccess,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { ArgumentError } from "./args"
import { BOOKMARKS_KEPT, SHOWN_DAYS } from "./bookmarks"
import type { FeedArea } from "./bookmarks"
import {
  CHANGES_MOST,
  EVENTS_AHEAD_MS,
  FIRST_DAYS,
  LIVE_TIMEOUT_MS,
} from "./changes"
import { ANSWER_MOST } from "./look"
import { CHAT_A } from "../messages/fake-messages-reader.test-support"
import { contextOf, openConversations, workOf } from "./rules.test-support"
import { offeredTools } from "./tools"
import type { AssistantContext, ToolResult } from "./types"
import { WorkUnavailable } from "./work"
import type { WorkJob } from "./work"

const NOW = Date.parse("2026-12-24T10:00:00.000Z")
const HOUR = 3_600_000
const DAY = 24 * HOUR
const FEED = "11111111-1111-4111-8111-111111111111"
const OTHER_FEED = "22222222-2222-4222-8222-222222222222"
const iso = (ms: number) => new Date(ms).toISOString()

type AreaAnswer = GateAssistantChanges["areas"][number]
type Entry = AreaAnswer["items"][number]
type Text = Omit<GateAssistantLookTexts["items"][number], "id" | "unknown">
type ChangesJob = Extract<WorkJob, { kind: "changes" }>
type TextsJob = Extract<WorkJob, { kind: "look_texts" }>

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

/** The rows of a list of changes, as core keeps it: an item is on it once, where it last changed. */
type Row = {
  area: FeedArea
  id: string
  seq: number
  at: number
  from: string
  text: Text
  sensitive: boolean
  /** The id in its facts, when that is another one than it goes by. */
  factId?: string
}

const event = (id: string, start: number, extra = {}) => ({
  id,
  calendarId: "c1",
  title: `Event ${id}`,
  start: iso(start),
  end: iso(start + HOUR),
  allDay: false,
  location: null,
  notes: "Bring the key",
  hasAttendees: false,
  recurring: false,
  modifiedAt: iso(NOW - 40 * DAY),
  ...extra,
})
const reminder = (id: string, title: string, extra = {}) => ({
  id,
  listId: "l1",
  title,
  notes: "Not for others",
  due: null,
  completed: false,
  completedAt: null,
  modifiedAt: null,
  ...extra,
})
const todo = (id: string, name: string, extra = {}) => ({
  id,
  name,
  status: "open" as const,
  notes: "The long story",
  tags: [],
  area: null,
  project: null,
  dueDate: null,
  activationDate: null,
  modificationDate: null,
  creationDate: null,
  ...extra,
})

const project = (id: string, name: string, extra = {}) => ({
  id,
  name,
  notes: "",
  area: null,
  tags: [],
  status: "open" as const,
  headings: [],
  todoCount: 0,
  ...extra,
})

const line = (
  thing: string,
  see: number,
  hide: AccessHide[] = [],
  party = "claude"
): GateAccessLine => ({ party, thing, see, hide })
const person = (id: string, address: string): GateAccessGroup => ({
  id,
  kind: "person",
  name: id,
  match: [address],
  about: "",
  areas: [],
})
const only = (...areas: string[]): Partial<GateAccessRules> => ({
  lines: areas.map((area) => line(`area:${area}`, 100)),
})
const EVERY = only("email", "texts", "money", "docs", "calendar", "todos")

/** A Mac: core with its list of changes, and what Things, Calendar and Reminders hold. */
function mac(rules: Partial<GateAccessRules>) {
  current?.cleanup()
  const apple = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS[APPLE_CONNECTOR])
  )
  if (!apple.ok) throw new Error(apple.errors.join("; "))
  const s = setup([manifest("things", THINGS_OPS), apple.value])
  current = s
  signedAccess(s.db, rules)
  // The names of items come from this key, so two Macs with the same one can be compared.
  s.db
    .prepare("INSERT INTO assistant_change_key (id, key) VALUES (1, ?)")
    .run(Buffer.alloc(32, 7))

  let seq = 0
  const rows = new Map<string, Row>()
  const todos = new Map<string, ReturnType<typeof todo>>()
  const jobs: WorkJob[] = []
  const m = {
    s,
    now: NOW,
    feed: FEED,
    jobs,
    sources: [] as GateAssistantChanges["sources"],
    calendars: [{ id: "c1", title: "Home", writable: true }],
    events: [] as ReturnType<typeof event>[],
    reminders: [] as ReturnType<typeof reminder>[],
    projects: [] as ReturnType<typeof project>[],
    skipped: 0,
    appleAway: false,
    thingsAway: false,
    /** What happens after core gave its facts, and before it gives the texts. */
    between: (): unknown => undefined,
    reply: undefined as ((job: WorkJob) => Promise<unknown>) | undefined,
    /** Puts an item on the list of changes, or moves it to the end. */
    change(area: FeedArea, id: string, extra: Partial<Row> = {}): void {
      seq += 1
      rows.set(`${area} ${id}`, {
        area,
        id,
        at: m.now,
        from: "ada@example.com",
        text: { who: "Ada", about: `About ${id}`, text: `Every word of ${id}` },
        sensitive: false,
        ...extra,
        seq,
      })
    },
    todo(id: string, name: string, extra = {}): void {
      todos.set(id, todo(id, name, extra))
      m.change("todos", id)
    },
    remove(area: FeedArea, id: string): void {
      m.change(area, id, { from: "" })
      todos.delete(id)
    },
  }

  /** Core's side of the job, as its schema and the issue describe it. */
  function changes(job: ChangesJob): GateAssistantChanges {
    const same = job.feed === m.feed
    const head = seq
    return {
      feed: m.feed,
      sources: m.sources,
      areas: job.areas.map(({ area, ...place }): AreaAnswer => {
        const after = same ? place.after : undefined
        const window =
          after === undefined
            ? { upTo: head, since: iso(m.now - job.days * DAY) }
            : same
              ? place.window
              : undefined
        const { again } = place
        const page =
          again !== undefined && after !== undefined
            ? again.flatMap((at) =>
                [...rows.values()].filter(
                  (row) => row.area === area && row.seq === at
                )
              )
            : [...rows.values()]
                .filter((row) => row.area === area && row.seq > (after ?? 0))
                .sort((a, b) => a.seq - b.seq)
        const scanned: Row[] = []
        const items: Entry[] = []
        for (const row of page) {
          if (items.length === job.limit) break
          scanned.push(row)
          const old =
            window !== undefined &&
            row.seq <= window.upTo &&
            row.at < Date.parse(window.since)
          if (old) continue
          const backlog =
            window !== undefined && row.seq <= window.upTo
              ? { backlog: true as const }
              : {}
          const { seq: at, id } = row
          const own = todos.get(id)
          if (row.from === "") items.push({ seq: at, id, gone: true })
          else if (area === "todos")
            items.push(
              own === undefined
                ? { seq: at, id, gone: true }
                : { seq: at, id, todo: own, ...backlog }
            )
          else
            items.push({
              seq: at,
              id,
              ...backlog,
              fact: {
                id: row.factId ?? id,
                version: String(at),
                addresses: [row.from],
                matches: { topics: [], unjudged: [] },
                sensitive: row.sensitive,
                length: 900,
              },
            })
        }
        if (again !== undefined && after !== undefined) {
          const cut = page[scanned.length]
          const looked =
            cut === undefined ? again.length : again.indexOf(cut.seq)
          return { area, upTo: after, more: true, items, again: looked }
        }
        const more = scanned.length < page.length
        const upTo = more ? (scanned.at(-1)?.seq ?? 0) : head
        return {
          area,
          upTo,
          more,
          items,
          ...(window !== undefined && upTo < window.upTo ? { window } : {}),
        }
      }),
    }
  }

  const textsOf = (job: TextsJob): GateAssistantLookTexts => ({
    items: job.items.flatMap(({ id }): GateAssistantLookTexts["items"] => {
      const row = [...rows.values()].find(
        (one) => (one.factId ?? one.id) === id
      )
      if (row === undefined) return [{ id, unknown: true as const }]
      return row.from === "" ? [] : [{ id, ...row.text }]
    }),
  })

  const work = workOf((job) => {
    jobs.push(job)
    // Core takes no job its schema does not know.
    const poll = validateGateAssistantWorkPoll({
      jobs: [{ id: "33333333-3333-4333-8333-333333333333", job }],
    })
    if (!poll.ok) throw new Error(poll.errors.join("; "))
    if (m.reply !== undefined) return m.reply(job)
    if (job.kind === "look_texts") {
      m.between()
      return Promise.resolve(textsOf(job))
    }
    if (job.kind !== "changes") throw new Error(job.kind)
    const answer = changes(job)
    const checked = validateGateAssistantChanges(answer)
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    return Promise.resolve(answer)
  })

  const appleReads: string[] = []
  function dataPlane({ path, query }: GateRequest): Reply {
    if (path.startsWith("/things/")) {
      if (m.thingsAway) return { status: 502, body: { message: "away" } }
      return path === "/things/areas"
        ? { status: 200, body: { areas: [{ id: "home", name: "Home" }] } }
        : { status: 200, body: { projects: m.projects } }
    }
    appleReads.push(path)
    if (m.appleAway) return { status: 502, body: { message: "away" } }
    if (path === "/apple/calendars")
      return { status: 200, body: { calendars: m.calendars } }
    if (path === "/apple/reminder-lists")
      return {
        status: 200,
        body: { calendars: [{ id: "l1", title: "Errands", writable: true }] },
      }
    if (path === "/apple/reminders")
      return {
        status: 200,
        body: { reminders: m.reminders, skipped: m.skipped },
      }
    const from = Date.parse(query.get("start") ?? "")
    const to = Date.parse(query.get("end") ?? "")
    if (!(to > from)) return { status: 400, body: {} }
    return {
      status: 200,
      body: {
        events: m.events.filter(
          (one) =>
            one.calendarId === query.get("calendarId") &&
            Date.parse(one.end) > from &&
            Date.parse(one.start) < to
        ),
        skipped: m.skipped,
      },
    }
  }

  const context = (extra: Partial<AssistantContext> = {}): AssistantContext =>
    contextOf(s, { dataPlane, work, now: () => m.now, ...extra })
  const run = (
    bookmark?: string,
    extra: Partial<AssistantContext> = {},
    surfaces: readonly AssistantSurface[] = ASSISTANT_SURFACES
  ): Promise<ToolResult> => {
    const own = context(extra)
    const tool = offeredTools(s.db, surfaces, own).find(
      (offer) => offer.tool.name === "changes_since"
    )?.tool
    if (tool === undefined) throw new Error("not offered")
    return tool.run(bookmark === undefined ? {} : { bookmark }, own)
  }
  return { ...m, m, context, run, appleReads, rows }
}

type Answer = {
  items: Record<string, unknown>[]
  bookmark: string
  more?: true
  startedOver?: true
  days?: number
  onlyCounted?: number
  stillSyncing?: { connector: string; lastSyncedAt?: string }[]
}

function value(result: ToolResult): Answer {
  if (result.outcome !== "ok") throw new Error(JSON.stringify(result))
  return result.value as Answer
}
const said = ({ items }: Answer): unknown[] =>
  items.map(
    (item) =>
      item["about"] ?? item["title"] ?? (item["gone"] === true ? "gone" : item)
  )
/** All of an answer but the bookmark, which is drawn anew each time. */
const apart = (answer: Answer): string =>
  JSON.stringify({ ...answer, bookmark: "" })

const PRIVATE: Partial<GateAccessRules> = {
  groups: [person("bea", "bea@example.org")],
  lines: [...(EVERY.lines ?? []), line("group:bea", 0)],
}

describe("after an outage", () => {
  it("gives each item that changed once, as it is now, and then nothing more", async () => {
    const { m, run } = mac(EVERY)
    m.change("email", "m1")
    m.change("docs", "d1")
    m.todo("t1", "Buy stamps")
    m.todo("t2", "Paint the shed")
    m.events = [event("e1", NOW + DAY), event("e2", NOW + 2 * DAY)]
    m.reminders = [reminder("r1", "Call Ada"), reminder("r2", "Water plants")]
    const first = value(await run())
    expect(first.days).toBe(FIRST_DAYS)
    expect(first).not.toHaveProperty("startedOver")
    expect(said(first)).toEqual([
      "Event e1",
      "Event e2",
      "Call Ada",
      "Water plants",
      "About m1",
      "About d1",
      "Buy stamps",
      "Paint the shed",
    ])

    // Two days away: some of it changed, and one item several times.
    m.now = NOW + 2 * DAY
    m.change("email", "m1", { text: { about: "First correction" } })
    m.change("texts", "c1", { text: { who: "Bea", about: "Supper" } })
    m.change("email", "m1", { text: { about: "Second correction" } })
    m.change("money", "p1", { text: { about: "Lumber" } })
    m.todo("t1", "Buy stamps", { status: "completed" })
    m.remove("todos", "t2")
    m.events = [
      event("e2", NOW + 2 * DAY + 5 * HOUR),
      event("e3", NOW + 6 * DAY),
    ]
    m.reminders = [reminder("r2", "Water plants")]
    const second = value(await run(first.bookmark))
    expect(second).not.toHaveProperty("days")
    expect(second.items.slice(0, 6)).toMatchObject([
      { area: "calendar", id: "e2", start: iso(NOW + 2 * DAY + 5 * HOUR) },
      { area: "calendar", id: "e3" },
      { area: "email", about: "Second correction" },
      { area: "texts", about: "Supper" },
      { area: "money", about: "Lumber" },
      { area: "todos", id: "t1", status: "completed" },
    ])
    // What is gone comes last, in an order that tells nothing.
    const gone = second.items.slice(6)
    expect(gone.every((item) => item["gone"] === true)).toBe(true)
    expect(gone.map(({ area }) => area).sort()).toEqual([
      "calendar",
      "todos",
      "todos",
    ])
    const { bookmark, ...rest } = value(await run(second.bookmark))
    expect(rest).toEqual({ items: [] })
    expect(bookmark).not.toBe(second.bookmark)
  })

  it("names an item the same in every answer, never by its id, and another party's differently", async () => {
    const { m, run } = mac({
      lines: [
        ...(only("email", "texts").lines ?? []),
        line("area:email", 100, [], "other"),
      ],
    })
    m.change("texts", "+15550101234", { text: { who: "Bea" } })
    m.change("email", "m1")
    const first = value(await run())
    m.change("email", "m1")
    m.remove("texts", "+15550101234")
    const second = value(await run(first.bookmark))
    const refs = (answer: Answer) =>
      new Map(answer.items.map((item) => [item["area"], item["ref"]]))
    expect(refs(second)).toEqual(refs(first))
    expect(refs(first).get("email")).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(JSON.stringify([first, second])).not.toContain("5550101234")
    // `gone` holds no more than which one it is.
    expect(second.items.at(-1)).toEqual({
      area: "texts",
      ref: refs(first).get("texts"),
      gone: true,
    })
    const other = value(await run(undefined, { party: "other" }))
    expect(other.items).toHaveLength(1)
    expect(refs(other).get("email")).not.toBe(refs(first).get("email"))
  })

  it("answers the same bookmark again, for an answer that was lost", async () => {
    const { m, run } = mac(EVERY)
    m.change("email", "m1")
    m.events = [event("e1", NOW + DAY), event("e2", NOW + 2 * DAY)]
    const { bookmark } = value(await run())
    m.change("email", "m2")
    m.remove("email", "m1")
    m.events = [event("e2", NOW + 3 * DAY)]
    const lost = value(await run(bookmark))
    expect(said(lost)).toEqual(["Event e2", "About m2", "gone", "gone"])
    const again = value(await run(bookmark))
    expect(apart(again)).toBe(apart(lost))
    expect(value(await run(again.bookmark)).items).toEqual([])
    expect(value(await run(lost.bookmark)).items).toEqual([])
  })

  it("keeps a bookmark that is sent over and over, and forgets the oldest of the others", async () => {
    const { m, run } = mac(only("email"))
    const old = value(await run()).bookmark
    const { bookmark } = value(await run())
    for (let i = 0; i < BOOKMARKS_KEPT + 5; i += 1) {
      m.now += 1000
      await run(bookmark)
    }
    expect(value(await run(bookmark))).not.toHaveProperty("startedOver")
    expect(value(await run(old)).startedOver).toBe(true)
    const kept = m.s.db
      .prepare("SELECT count(*) AS n FROM assistant_bookmarks")
      .get()
    expect(kept?.["n"]).toBe(BOOKMARKS_KEPT)
  })

  it("starts over in the same way whatever is wrong with a bookmark", async () => {
    const make = () => {
      const made = mac({
        lines: [
          ...(EVERY.lines ?? []),
          line("area:email", 100, [], "other"),
          line("area:calendar", 100, [], "other"),
        ],
      })
      made.m.change("email", "m0", { at: NOW - 40 * DAY })
      made.m.change("email", "m1")
      made.m.events = [event("e1", NOW + DAY)]
      return made
    }
    const unknown = value(await make().run("no-such-bookmark"))
    expect(unknown).toMatchObject({ startedOver: true, days: FIRST_DAYS })
    expect(said(unknown)).toEqual(["Event e1", "About m1"])

    const others = make()
    const theirs = value(await others.run(undefined, { party: "other" }))
    expect(apart(value(await others.run(theirs.bookmark)))).toBe(apart(unknown))

    const rebuilt = make()
    const { bookmark } = value(await rebuilt.run())
    rebuilt.m.feed = OTHER_FEED
    const over = value(await rebuilt.run(bookmark))
    expect(apart(over)).toBe(apart(unknown))
    expect(value(await rebuilt.run(over.bookmark)).items).toEqual([])
  })
})

describe("what the owner closed", () => {
  /** The same Mac with and without the items the rules close: the answers must not differ. */
  const both = async (
    rules: Partial<GateAccessRules>,
    fill: (made: ReturnType<typeof mac>, hidden: boolean) => void,
    change: (made: ReturnType<typeof mac>, hidden: boolean) => void
  ): Promise<{ withHidden: string[]; without: string[]; first: Answer }> => {
    const ask = async (hidden: boolean) => {
      const made = mac(rules)
      fill(made, hidden)
      const first = value(await made.run())
      made.m.now += HOUR
      change(made, hidden)
      const second = value(await made.run(first.bookmark))
      return { first, texts: [apart(first), apart(second)] }
    }
    const { texts: without } = await ask(false)
    const { texts: withHidden, first } = await ask(true)
    return { withHidden, without, first }
  }

  it("invariant: an area that is closed leaves no trace in an answer", async () => {
    const { withHidden, without, first } = await both(
      only("email", "calendar"),
      ({ m }, hidden) => {
        m.change("email", "m1")
        m.events = [event("e1", NOW + DAY)]
        if (!hidden) return
        for (let i = 0; i < CHANGES_MOST * 2; i += 1)
          m.change("texts", `c${String(i)}`)
        m.change("docs", "d1")
        m.todo("t1", "Buy stamps")
        m.reminders = [reminder("r1", "Call Ada")]
        m.sources = [
          { connector: "messages", areas: ["texts"], syncing: true },
          { connector: "drive", areas: ["docs"], syncing: true },
        ]
      },
      ({ m }, hidden) => {
        m.change("email", "m1")
        if (!hidden) return
        m.remove("texts", "c1")
        m.remove("docs", "d1")
        m.remove("todos", "t1")
        m.reminders = []
      }
    )
    expect(withHidden).toEqual(without)
    expect(said(first)).toEqual(["Event e1", "About m1"])
  })

  it("never asks core for an area that is closed, nor reads its lists", async () => {
    const { m, run, appleReads } = mac(only("email"))
    m.change("email", "m1")
    await run()
    expect(
      m.jobs.flatMap((job) => (job.kind === "changes" ? job.areas : []))
    ).toEqual([{ area: "email" }])
    expect(appleReads).toEqual([])
  })

  it("invariant: one person who is closed leaves no trace, however many pages of theirs there are", async () => {
    const theirs = { from: "bea@example.org" }
    const { withHidden, without, first } = await both(
      PRIVATE,
      ({ m }, hidden) => {
        m.change("email", "m1")
        if (hidden)
          for (let i = 0; i < CHANGES_MOST * 3; i += 1)
            m.change("email", `b${String(i)}`, theirs)
        m.change("email", "m2")
      },
      ({ m }, hidden) => {
        if (hidden)
          for (let i = 0; i < CHANGES_MOST; i += 1)
            m.remove("email", `b${String(i)}`)
        for (let i = 0; i < CHANGES_MOST; i += 1)
          m.change("email", `n${String(i)}`)
        if (hidden)
          for (let i = 0; i < CHANGES_MOST; i += 1)
            m.change("email", `b${String(i)}`, theirs)
      }
    )
    expect(withHidden).toEqual(without)
    expect(said(first)).toEqual(["About m1", "About m2"])
    // Just as many as fit, with only hidden ones after them: there is no more to ask for.
    expect(withHidden[1]).not.toContain('"more"')
  })

  it("invariant: an event or a to-do that is closed leaves no trace, gone or not", async () => {
    const rules = {
      lines: [
        ...(only("calendar", "todos").lines ?? []),
        line("item:calendar:e9", 0),
        line("item:todos:t9", 0),
        line("item:todos:r9", 0),
      ],
    }
    const { withHidden, without } = await both(
      rules,
      ({ m }, hidden) => {
        m.todo("t1", "Buy stamps")
        m.events = [event("e1", NOW + DAY)]
        if (!hidden) return
        m.todo("t9", "A surprise")
        m.events.push(event("e9", NOW + DAY))
        m.reminders = [reminder("r9", "A secret")]
      },
      ({ m }, hidden) => {
        m.events = [event("e1", NOW + 2 * DAY)]
        if (hidden) m.remove("todos", "t9")
        m.reminders = []
      }
    )
    expect(withHidden).toEqual(without)
  })

  it("does not say that an item is gone when the party was never given it", async () => {
    const { m, run } = mac(only("email", "calendar"))
    m.change("email", "m1")
    const { bookmark } = value(await run())
    m.change("email", "m2")
    m.remove("email", "m2")
    expect(value(await run(bookmark)).items).toEqual([])
  })

  it("does not say that an item is gone once the owner closed it", async () => {
    const { m, run } = mac(only("email", "calendar"))
    m.change("email", "m1")
    m.change("email", "m2")
    m.events = [event("e1", NOW + DAY), event("e2", NOW + DAY)]
    const first = value(await run())
    expect(first.items).toHaveLength(4)
    signedAccess(m.s.db, {
      lines: [
        ...(only("email", "calendar").lines ?? []),
        line("item:email:m1", 0),
        line("item:calendar:e1", 0),
      ],
    })
    // e1 is still there, so nothing says otherwise; then it goes, and nothing says that either.
    const second = value(await run(first.bookmark))
    expect(second.items).toEqual([])
    m.remove("email", "m1")
    m.remove("email", "m2")
    m.events = []
    const third = value(await run(second.bookmark))
    // e2 was still there under the new rules. What m2 would be under them nobody can say any more.
    expect(third.items).toEqual([
      { area: "calendar", ref: first.items[1]?.["ref"], gone: true },
    ])
  })

  it("does not say that an item is gone which changed after its sender was closed", async () => {
    const { m, run } = mac(EVERY)
    m.change("email", "m1", { from: "bea@example.org" })
    const first = value(await run())
    expect(first.items).toHaveLength(1)
    signedAccess(m.s.db, PRIVATE)
    m.change("email", "m1", { from: "bea@example.org" })
    const second = value(await run(first.bookmark))
    m.remove("email", "m1")
    expect(value(await run(second.bookmark)).items).toEqual([])
  })

  it("invariant: does not say that a mail is gone whose sender was closed since", async () => {
    const { m, run } = mac(EVERY)
    m.change("email", "m1", { from: "bea@example.org" })
    const first = value(await run())
    signedAccess(m.s.db, PRIVATE)
    m.remove("email", "m1")
    expect(value(await run(first.bookmark)).items).toEqual([])
  })

  it("invariant: does not say to an older bookmark that an event is gone which was closed since", async () => {
    const { m, run } = mac(only("calendar"))
    m.events = [event("e1", NOW + DAY)]
    const first = value(await run())
    expect(first.items).toHaveLength(1)
    signedAccess(m.s.db, {
      lines: [line("area:calendar", 100), line("item:calendar:e1", 0)],
    })
    const second = value(await run(first.bookmark))
    m.events = []
    for (const { bookmark } of [first, second])
      expect(value(await run(bookmark)).items).toEqual([])
  })

  it("goes by the id in the facts, and names the item by the one that lasts", async () => {
    const { m, run } = mac({
      lines: [...(only("texts").lines ?? []), line("item:texts:first-text", 0)],
    })
    m.change("texts", "day", { factId: "first-text" })
    m.change("texts", "other", { factId: "another-text" })
    const first = value(await run())
    expect(said(first)).toEqual(["About other"])
    m.change("texts", "other", { factId: "a-later-text" })
    const second = value(await run(first.bookmark))
    expect(second.items[0]?.["ref"]).toBe(first.items[0]?.["ref"])
  })

  it("does not say that an item is gone which the party knew only by number in the end", async () => {
    const { m, run } = mac({
      groups: [person("bea", "bea@example.org")],
      lines: [
        ...(only("email", "calendar").lines ?? []),
        line("group:bea", 10),
      ],
    })
    m.change("email", "m1")
    const first = value(await run())
    expect(first.items).toHaveLength(1)
    m.change("email", "m1", { from: "bea@example.org" })
    const second = value(await run(first.bookmark))
    expect(second).toMatchObject({ items: [], onlyCounted: 1 })
    m.remove("email", "m1")
    expect(value(await run(second.bookmark)).items).toEqual([])
  })

  it("does not say so either when that came with a read that started over", async () => {
    const { m, run } = mac({
      groups: [person("bea", "bea@example.org")],
      lines: [line("area:email", 100), line("group:bea", 10)],
    })
    m.change("email", "m1")
    await run()
    m.change("email", "m1", { from: "bea@example.org" })
    const { bookmark } = value(await run())
    m.remove("email", "m1")
    expect(value(await run(bookmark)).items).toEqual([])
  })

  it("invariant: calls a to-do private by its own words, though its notes call them a password", async () => {
    const { m, run } = mac({ lines: [line("area:todos", 100, ["sensitive"])] })
    const { bookmark } = value(await run())
    m.todo("t1", "Reset therapy", { notes: "The wifi password is therapy" })
    expect(value(await run(bookmark)).items).toMatchObject([
      { id: "t1", withheld: true },
    ])
  })

  it("keeps the place of an area while it is closed, and starts one afresh that is opened", async () => {
    const { m, run } = mac(only("email"))
    m.change("texts", "c0", { at: NOW - 40 * DAY })
    m.change("texts", "c1")
    m.change("email", "m1")
    const first = value(await run())
    expect(said(first)).toEqual(["About m1"])
    signedAccess(m.s.db, only("texts", "calendar"))
    m.change("email", "m2")
    m.events = [event("e1", NOW + DAY)]
    const second = value(await run(first.bookmark))
    // The texts of the last days, as in a first call, and nothing of the mail that is closed.
    expect(said(second)).toEqual(["Event e1", "About c1"])
    expect(second).not.toHaveProperty("startedOver")
    signedAccess(m.s.db, only("email", "texts", "calendar"))
    expect(said(value(await run(second.bookmark)))).toEqual(["About m2"])
  })

  it("invariant: gives a to-do no more than what it is kept in, also when that was closed meanwhile", async () => {
    const { m, run } = mac(EVERY)
    m.projects = [project("p1", "Garden"), project("p2", "Attic")]
    m.todo("t1", "Prune the roses", { project: "Garden" })
    m.todo("t2", "Sweep the floor", { project: "Attic" })
    m.todo("t3", "Mend the gate", { area: "Home" })
    m.change("email", "m1")
    const closed = (...ids: string[]) => ({
      lines: [
        ...(EVERY.lines ?? []),
        ...ids.map((id) => line(`item:todos:${id}`, 0)),
      ],
    })
    m.between = () => signedAccess(m.s.db, closed("p1", "home"))
    expect(said(value(await run()))).toEqual(["About m1", "Sweep the floor"])
    m.between = () => undefined
    signedAccess(m.s.db, closed("p2"))
    expect(said(value(await run()))).toEqual([
      "About m1",
      "Prune the roses",
      "Mend the gate",
    ])
  })

  it("leaves the to-dos for the next call when Things does not say what they are kept in", async () => {
    const { m, run } = mac(EVERY)
    const synced = "2026-12-20T08:00:00.000Z"
    m.sources = [
      {
        connector: "things",
        areas: ["todos"],
        syncing: false,
        lastSyncedAt: synced,
      },
    ]
    const start = value(await run()).bookmark
    m.todo("t1", "Buy stamps")
    m.change("email", "m1")
    m.thingsAway = true
    const during = value(await run(start))
    expect(said(during)).toEqual(["About m1"])
    expect(during).not.toHaveProperty("more")
    expect(during.stillSyncing).toEqual([
      { connector: "things", lastSyncedAt: synced },
    ])
    m.thingsAway = false
    const after = value(await run(during.bookmark))
    expect(said(after)).toEqual(["Buy stamps"])
    expect(after).not.toHaveProperty("stillSyncing")
  })

  it("covers only the tools within the Mac's own ceiling", async () => {
    const { m, run } = mac(EVERY)
    m.change("email", "m1")
    m.todo("t1", "Buy stamps")
    m.events = [event("e1", NOW + DAY)]
    m.reminders = [reminder("r1", "Call Ada")]
    expect(said(value(await run(undefined, {}, ["things"])))).toEqual([
      "Buy stamps",
    ])
    expect(said(value(await run(undefined, {}, ["reminders"])))).toEqual([
      "Call Ada",
    ])
    expect(said(value(await run(undefined, {}, ["look", "calendar"])))).toEqual(
      ["Event e1", "About m1"]
    )
  })

  it("invariant: gives no text when the owner chose other conversations meanwhile, and keeps their place", async () => {
    const { m, run } = mac(EVERY)
    const start = value(await run()).bookmark
    m.change("texts", "day1")
    m.change("docs", "d1")
    m.between = () => openConversations(m.s.db, { conversations: [CHAT_A] })
    const during = value(await run(start))
    expect(said(during)).toEqual(["About d1"])
    m.between = () => undefined
    expect(said(value(await run(during.bookmark)))).toEqual(["About day1"])
  })

  it("invariant: asks core for no text while the owner's choice does not verify", async () => {
    const { m, run, jobs } = mac(EVERY)
    openConversations(m.s.db, { conversations: [CHAT_A] })
    m.change("texts", "day1")
    m.s.db.exec(
      "UPDATE approved_messages_conversations SET payload_json = '{}'"
    )
    expect(said(value(await run()))).toEqual([])
    expect(
      jobs.flatMap((job) =>
        job.kind === "changes" ? job.areas.map(({ area }) => area) : []
      )
    ).not.toContain("texts")
  })

  it("invariant: never asks core what changed among the owner's memories", async () => {
    const { run, jobs } = mac(only("email", "memories"))
    value(await run())
    expect(
      jobs.flatMap((job) =>
        job.kind === "changes" ? job.areas.map(({ area }) => area) : []
      )
    ).toEqual(["email"])
  })

  it("invariant: decides again after the texts, and keeps the place of an area closed meanwhile", async () => {
    const { m, run } = mac(EVERY)
    m.events = [event("e0", NOW + DAY)]
    const start = value(await run()).bookmark
    m.sources = [{ connector: "gmail", areas: ["email"], syncing: true }]
    m.change("email", "m1")
    m.change("docs", "d1")
    m.todo("t1", "Buy stamps")
    m.events.push(event("e1", NOW + DAY))
    m.between = () => signedAccess(m.s.db, only("docs"))
    const during = value(await run(start))
    expect(said(during)).toEqual(["About d1"])
    expect(during).not.toHaveProperty("more")
    expect(during).not.toHaveProperty("stillSyncing")
    m.between = () => undefined
    signedAccess(m.s.db, EVERY)
    expect(said(value(await run(during.bookmark)))).toEqual([
      "Event e1",
      "About m1",
      "Buy stamps",
    ])
  })

  it("invariant: drops what the model wrote when the owner hid more while it was writing", async () => {
    const { m, run } = mac({ lines: [line("area:email", 45)] })
    m.change("email", "m1", {
      text: { about: "The price", summary: "It is twelve hundred." },
    })
    m.between = () => {
      const { layers } = accessState(m.s.db)
      closeAccess(m.s.db, {
        rules: {
          edition: 1,
          dial: 0,
          groups: [],
          lines: [line("area:email", 45, ["amounts"])],
        },
        replaces: accessHash(layers),
      })
    }
    expect(value(await run()).items).toMatchObject([
      { about: "The price", summaryNotReady: true },
    ])
  })
})

describe("how much of an item", () => {
  it("is what the list tools give of it, and never the notes", async () => {
    const { m, run } = mac({
      lines: [
        line("area:email", 100, ["sensitive"]),
        line("area:todos", 100, ["contact"]),
        line("area:calendar", 100, ["when"]),
      ],
    })
    const { bookmark } = value(await run())
    m.change("email", "m1", { sensitive: true })
    m.todo("t1", "Write to ada@example.com", { area: "Home", tags: ["mail"] })
    m.events = [event("e1", NOW + DAY)]
    m.reminders = [reminder("r1", "Call Ada")]
    const { items } = value(await run(bookmark))
    const own = items.map(({ ref, ...item }) => {
      expect(ref).toMatch(/^[A-Za-z0-9_-]{22}$/)
      return item
    })
    expect(own.slice(0, 2)).toEqual([
      {
        area: "todos",
        id: "r1",
        due: null,
        listId: "l1",
        title: "Call Ada",
        list: "Errands",
      },
      {
        area: "todos",
        thingsArea: "Home",
        id: "t1",
        status: "open",
        deadline: null,
        title: "Write to [hidden]",
        project: null,
        tags: ["mail"],
      },
    ])
    // After those with a date, in no order: a place among those would show their own.
    expect(own.slice(2)).toEqual(
      expect.arrayContaining([
        { area: "email", withheld: true },
        {
          area: "calendar",
          id: "e1",
          calendarId: "c1",
          start: "[hidden]",
          end: "[hidden]",
          title: "Event e1",
          place: null,
          calendar: "Home",
        },
      ])
    )
    expect(own).toHaveLength(4)
  })

  it("is only a number where the owner opened only that, once for an event", async () => {
    const { m, run } = mac({
      lines: [
        line("area:email", 10),
        line("area:calendar", 100),
        line("item:calendar:e1", 10),
      ],
    })
    m.change("email", "m1")
    m.change("email", "m2")
    m.events = [event("e1", NOW + DAY)]
    // How many there were would tell when each one drops out of the last days.
    const start = value(await run())
    expect(start).toMatchObject({ items: [], onlyCounted: 1 })
    m.change("email", "m1")
    m.change("email", "m2")
    const first = value(await run(start.bookmark))
    expect(first).toMatchObject({ items: [], onlyCounted: 2 })
    m.events = [event("e1", NOW + 2 * DAY)]
    m.change("email", "m1")
    expect(value(await run(first.bookmark))).toMatchObject({
      items: [],
      onlyCounted: 1,
    })
    expect(new Set(m.jobs.map(({ kind }) => kind))).toEqual(
      new Set(["changes"])
    )
  })

  it("comes again when its summary is ready", async () => {
    const { m, run } = mac({ lines: [line("area:email", 60)] })
    m.change("email", "m1", { text: { about: "The survey", later: true } })
    const first = value(await run())
    expect(first.items).toMatchObject([{ summaryNotReady: true }])
    m.change("email", "m1", {
      text: { about: "The survey", summary: "It went well." },
    })
    expect(value(await run(first.bookmark)).items).toMatchObject([
      { text: "It went well.", summarized: true },
    ])
  })
})

describe("a date that is hidden", () => {
  const HIDES: Partial<GateAccessRules> = {
    groups: [person("bea", "bea@example.org")],
    lines: [...(EVERY.lines ?? []), line("group:bea", 100, ["when"])],
  }

  it("invariant: does not come out by asking for the last days until the item is not in them", async () => {
    const { m, run } = mac(HIDES)
    const from = "bea@example.org"
    m.change("email", "b1", { from, at: NOW - (FIRST_DAYS - 1) * DAY })
    m.change("email", "m1")
    const answers: string[] = []
    for (const days of [0, 2]) {
      m.now = NOW + days * DAY
      answers.push(apart(value(await run())))
    }
    expect(answers[0]).toBe(answers[1])
    expect(answers[0]).toContain("About m1")
    expect(answers[0]).not.toContain("About b1")
  })

  it("keeps nothing back of what changes after that, and does not call it gone unseen", async () => {
    const { m, run } = mac(HIDES)
    const from = "bea@example.org"
    m.change("email", "b1", { from })
    m.change("email", "b2", { from })
    const first = value(await run())
    expect(first.items).toEqual([])
    m.change("email", "b1", { from })
    m.remove("email", "b2")
    const second = value(await run(first.bookmark))
    expect(said(second)).toEqual(["About b1"])
    m.remove("email", "b1")
    expect(said(value(await run(second.bookmark)))).toEqual(["gone"])
  })

  it("invariant: does not come out of an item that is only said to be private", async () => {
    const { m, run } = mac({
      lines: ["email", "todos"].map((area) =>
        line(`area:${area}`, 100, ["sensitive"])
      ),
    })
    m.change("email", "s1", { sensitive: true })
    // The owner's words for what is private are in its text, so core did not know.
    m.change("email", "s2", { text: { about: "Your therapy session" } })
    m.todo("t1", "Call the therapist")
    m.change("email", "m1")
    const first = value(await run())
    expect(said(first)).toEqual(["About m1"])
    for (const id of ["s1", "s2"]) m.change("email", id, { sensitive: true })
    m.todo("t1", "Call the therapist")
    m.change("email", "m2")
    const { items } = value(await run(first.bookmark))
    expect(items.map((item) => item["withheld"] ?? item["about"])).toEqual([
      "About m2",
      true,
      true,
      true,
    ])
  })

  it("does not come out of what a mailbox held that was only now connected", async () => {
    const { m, run, context } = mac(HIDES)
    const { bookmark } = value(await run())
    m.change("email", "b1", { from: "bea@example.org" })
    m.change("email", "m1")
    const { work } = context()
    const ask = workOf(async (job, options) => {
      const answer = await work?.ask(job, options)
      if (job.kind !== "changes") return answer
      const read = answer as GateAssistantChanges
      const areas = read.areas.map(({ items, ...area }) => ({
        ...area,
        items: items.map((item) => ({ ...item, backlog: true })),
      }))
      return { ...read, areas }
    })
    expect(said(value(await run(bookmark, { work: ask })))).toEqual([
      "About m1",
    ])
  })
})

describe("a password that one item gives away", () => {
  it("invariant: is hidden in all of them, however many jobs their texts took", async () => {
    const { m, run } = mac(EVERY)
    m.change("email", "m0", {
      text: { about: "Wifi", text: "The wifi password is bluewhale77." },
    })
    for (let i = 1; i < 45; i += 1)
      m.change(i % 2 === 0 ? "email" : "docs", `m${String(i)}`, {
        text: { about: `Note ${String(i)}`, text: "bluewhale77 it is" },
      })
    const answer = value(await run())
    expect(answer.items).toHaveLength(45)
    const jobs = m.jobs.filter((job) => job.kind === "look_texts")
    expect(jobs).toHaveLength(3)
    // Core hides it before it answers, so each job names the items of the others.
    for (const { items, beside = [] } of jobs) {
      const named = [...items, ...beside].map(({ id }) => id)
      expect(new Set(named).size).toBe(45)
    }
    expect(JSON.stringify(answer)).not.toContain("bluewhale77")
  })
})

describe("an event whose time is hidden", () => {
  const hidden = { lines: [line("area:calendar", 100, ["when"])] }

  it("invariant: does not show by a first call when it ends or comes in, but by the week", async () => {
    const { m, run } = mac(hidden)
    m.events = [
      event("ends", NOW - HOUR),
      event("later", NOW + EVENTS_AHEAD_MS + HOUR),
    ]
    const seen: string[] = []
    for (let at = NOW - 3 * HOUR; at < NOW + 5 * HOUR; at += HOUR / 2) {
      m.now = at
      seen.push(apart(value(await run())))
    }
    expect(new Set(seen).size).toBe(1)
    expect(seen[0]).toContain("Event ends")
  })

  it.each([14.2, 14.7, 15.3])(
    "invariant: does not show by which bookmarks tell of one that came late, %s days on",
    async (days) => {
      const { m, run } = mac(hidden)
      const bookmarks: string[] = []
      for (let at = 0; at < 36; at += 4) {
        m.now = NOW + at * HOUR
        bookmarks.push(value(await run()).bookmark)
      }
      m.events = [event("late", NOW + days * DAY, { modifiedAt: null })]
      for (const bookmark of bookmarks)
        expect(said(value(await run(bookmark)))).toEqual(["Event late"])
    }
  )

  it("is not said to be gone once it is over, only when it was deleted", async () => {
    const { m, run } = mac(hidden)
    m.events = [event("e1", NOW + HOUR), event("e2", NOW + 2 * HOUR)]
    let { bookmark } = value(await run())
    for (let day = 1; day < 20; day += 3) {
      m.now = NOW + day * DAY
      const next = value(await run(bookmark))
      expect(next.items).toEqual([])
      ;({ bookmark } = next)
    }
    m.now = NOW
    const again = value(await run())
    m.events.shift()
    m.now = NOW + 9 * DAY
    expect(said(value(await run(again.bookmark)))).toEqual(["gone"])
  })
})

describe("pages", () => {
  it("gives at most 50 at a time, across all areas, and each once", async () => {
    const { m, run } = mac(EVERY)
    m.reminders = Array.from({ length: 30 }, (_, i) =>
      reminder(`r${String(i)}`, `Reminder ${String(i)}`)
    )
    for (let i = 0; i < 60; i += 1) m.change("email", `m${String(i)}`)
    for (let i = 0; i < 20; i += 1) m.todo(`t${String(i)}`, `Do ${String(i)}`)
    // Old mail is not news, wherever the first read stops.
    m.change("email", "old", { at: NOW - 40 * DAY })
    const pages: Answer[] = []
    let bookmark: string | undefined
    do {
      const page = value(await run(bookmark))
      pages.push(page)
      ;({ bookmark } = page)
    } while (pages.at(-1)?.more === true)
    // The last one is for what waited, and says the same when that is nothing.
    expect(pages.map(({ items }) => items.length)).toEqual([50, 50, 10, 0])
    expect(pages.map(({ days }) => days)).toEqual([
      FIRST_DAYS,
      undefined,
      undefined,
      undefined,
    ])
    const all = pages.flatMap(said)
    expect(new Set(all).size).toBe(110)
    expect(all).not.toContain("About old")
    expect(value(await run(bookmark)).items).toEqual([])
  })

  it("keeps old items out of a first read that stops before the end of what core gave", async () => {
    const { m, run } = mac(only("email", "todos"))
    m.reminders = Array.from({ length: 30 }, (_, i) =>
      reminder(`r${String(i)}`, `Reminder ${String(i)}`)
    )
    for (let i = 0; i < 25; i += 1) m.change("email", `m${String(i)}`)
    m.change("email", "old", { at: NOW - 40 * DAY })
    const first = value(await run())
    expect(first.items).toHaveLength(CHANGES_MOST)
    // One that is old by its date, and changed since, is news all the same.
    m.change("email", "older", { at: NOW - 50 * DAY })
    const second = value(await run(first.bookmark))
    expect(said(second)).toEqual([
      ...Array.from({ length: 5 }, (_, i) => `About m${String(i + 20)}`),
      "About older",
    ])
  })

  it("says of each reminder that is gone, however many there are", async () => {
    const { m, run } = mac(only("todos"))
    m.reminders = Array.from({ length: 80 }, (_, i) =>
      reminder(`r${String(i)}`, `Reminder ${String(i)}`)
    )
    const first = value(await run())
    const second = value(await run(first.bookmark))
    m.reminders = [reminder("r0", "Reminder 0")]
    const third = value(await run(second.bookmark))
    const fourth = value(await run(third.bookmark))
    expect(
      [first, second, third, fourth].map((one) => one.items.length)
    ).toEqual([50, 30, 50, 29])
    const gone = [...third.items, ...fourth.items]
    expect(gone.every((item) => item["gone"] === true)).toBe(true)
    expect(new Set(gone.map((item) => item["ref"])).size).toBe(79)
    expect([third.more, fourth.more]).toEqual([true, undefined])
  })

  const HIDES: Partial<GateAccessRules> = {
    groups: [
      person("bea", "bea@example.org"),
      person("cleo", "cleo@example.org"),
    ],
    lines: [
      line("area:email", 100),
      line("group:bea", 100, ["when"]),
      line("group:cleo", 10),
    ],
  }
  const pagesOf = async (
    { run }: ReturnType<typeof mac>,
    bookmark?: string
  ): Promise<Answer[]> => {
    const pages = [value(await run(bookmark))]
    while (pages.at(-1)?.more === true) {
      expect(pages.length).toBeLessThan(30)
      pages.push(value(await run(pages.at(-1)?.bookmark)))
    }
    return pages
  }

  it("invariant: does not tell when one without a date changed by the page it is on", async () => {
    const answers: string[][] = []
    for (const place of [3, 70, 155]) {
      const made = mac(HIDES)
      const { m } = made
      const { bookmark } = value(await made.run())
      for (let i = 0; i < 160; i += 1) {
        if (i === place) {
          m.change("email", "hidden", { from: "bea@example.org" })
          m.change("email", "counted", { from: "cleo@example.org" })
        }
        m.change("email", `m${String(i)}`)
      }
      const pages = await pagesOf(made, bookmark)
      const all = pages.flatMap(said)
      expect(all).toHaveLength(161)
      expect(new Set(all).size).toBe(161)
      expect(pages.map(({ onlyCounted = 0 }) => onlyCounted)).toEqual([
        0, 0, 0, 0, 1,
      ])
      answers.push(pages.map(apart))
      expect(value(await made.run(pages.at(-1)?.bookmark)).items).toEqual([])
    }
    expect(answers[1]).toEqual(answers[0])
    expect(answers[2]).toEqual(answers[0])
    expect(answers[0]?.at(-1)).toContain("About hidden")
  })

  it.each(Array.from({ length: 12 }, (_, seed) => seed + 1))(
    "invariant: answers alike wherever what is hidden, counted or closed stands (%s)",
    async (seed) => {
      const rules: Partial<GateAccessRules> = {
        groups: ["bea", "cleo", "dora"].map((name) =>
          person(name, `${name}@example.org`)
        ),
        lines: [
          line("area:email", 100),
          line("area:texts", 100),
          // No rule about a person counts for these, so what is hidden in them is private.
          line("area:docs", 100, ["sensitive"]),
          line("area:money", 100, ["when"]),
          line("group:bea", 100, ["when"]),
          line("group:cleo", 10),
          line("group:dora", 0),
        ],
      }
      // The same each time, so one that fails can be run again.
      const random = (of: number) => {
        let state = of
        return (most: number): number => {
          state = (state * 48271) % 2147483647
          return state % most
        }
      }
      const areas = ["email", "texts", "docs", "money"] as const
      const told = async (twin: number): Promise<string[]> => {
        const shared = random(seed)
        const own = random(seed * 1000 + twin)
        const made = mac(rules)
        const { m, run } = made
        /** One stretch away: what is open changes in one order, and the rest anywhere in between. */
        const away = (part: number): void => {
          type Step = () => void
          const open: Step[] = []
          const rest: Step[] = []
          for (const area of areas) {
            const id = (kind: string, i: number) =>
              `${area}-${kind}${String(i)}`
            if (area !== "money")
              for (let i = shared(90); i > 0; i -= 1)
                open.push(() => m.change(area, id("open", i)))
            for (const [name, most] of [
              ["bea", 60],
              ["cleo", 6],
              ["dora", 90],
            ] as const) {
              const hidden =
                area !== "docs"
                  ? { from: `${name}@example.org` }
                  : // Of some only the text shows it.
                    name === "bea"
                    ? { text: { about: "Your therapy session" } }
                    : { sensitive: true }
              for (let i = shared(most); i > 0; i -= 1)
                rest.push(
                  part > 0 && i % 3 === 0
                    ? () => m.remove(area, id(name, i))
                    : () => m.change(area, id(name, i), hidden)
                )
            }
          }
          const steps = [...open]
          for (const step of rest) steps.splice(own(steps.length + 1), 0, step)
          for (const step of steps) step()
        }
        const answers: string[] = []
        let { bookmark } = value(await run())
        for (const part of [0, 1]) {
          away(part)
          let more: boolean | undefined = true
          for (let page = 0; more === true; page += 1) {
            expect(page).toBeLessThan(60)
            // Two of those that may wait go in the middle of it.
            if (page === 2) {
              m.remove("email", "email-bea1")
              m.change("texts", "texts-bea2", { from: "dora@example.org" })
            }
            const answer = value(await run(bookmark))
            answers.push(apart(answer))
            ;({ bookmark, more } = answer)
          }
        }
        return answers
      }
      const first = await told(1)
      expect(first.length).toBeGreaterThan(4)
      for (const twin of [2, 3]) expect(await told(twin)).toEqual(first)
    },
    20_000
  )

  it.each([true, false])(
    "invariant: does not tell where one stands that only its text shows to be private (bookmark: %s)",
    async (known) => {
      const answers: string[][] = []
      for (const place of [2, 55, 60]) {
        const made = mac({
          lines: [
            line("area:texts", 60, ["sensitive"]),
            line("area:email", 100),
          ],
        })
        const { m, run } = made
        const start = known ? value(await run()).bookmark : undefined
        for (let i = 0; i <= 60; i += 1)
          if (i === place)
            m.change("texts", "own", {
              text: { about: "Your therapy session" },
            })
          else m.change("texts", `t${String(i < place ? i : i - 1)}`)
        m.change("email", "m1")
        const first = value(await run(start))
        const pages = [first, ...(await pagesOf(made, first.bookmark))]
        expect(pages[0]?.items).toHaveLength(CHANGES_MOST)
        expect(pages.flatMap(said)).toHaveLength(known ? 62 : 61)
        answers.push(pages.map(apart))
      }
      expect(answers[1]).toEqual(answers[0])
      expect(answers[2]).toEqual(answers[0])
    }
  )

  it.each([49, 50])(
    "invariant: nor where one stands just past a full answer (%s others)",
    async (others) => {
      const answers: string[][] = []
      for (const place of [2, others]) {
        const made = mac({
          lines: [
            line("area:texts", 60, ["sensitive"]),
            line("area:email", 100),
          ],
        })
        const { m, run } = made
        const start = others === 49 ? value(await run()).bookmark : undefined
        if (others === 49) m.change("email", "m1")
        for (let i = 0; i <= others; i += 1)
          if (i === place)
            m.change("texts", "own", {
              text: { about: "Your therapy session" },
            })
          else m.change("texts", `t${String(i < place ? i : i - 1)}`)
        const first = value(await run(start))
        const pages = [first, ...(await pagesOf(made, first.bookmark))]
        answers.push(pages.map(apart))
      }
      expect(answers[1]).toEqual(answers[0])
      // A first read leaves no trace of it at all.
      if (others === 50) expect(answers[0]?.[0]).not.toContain('"more"')
    }
  )

  it.each([1, 5])(
    "invariant: nor when events that are only counted come with it (%s)",
    async (counted) => {
      const answers: string[][] = []
      for (const place of [2, 50]) {
        const made = mac({
          lines: [
            line("area:texts", 60, ["sensitive"]),
            line("area:calendar", 10),
          ],
        })
        const { m, run } = made
        m.events = Array.from({ length: counted }, (_, i) =>
          event(`e${String(i)}`, NOW + (i + 1) * HOUR)
        )
        for (let i = 0; i <= 50; i += 1)
          if (i === place)
            m.change("texts", "own", {
              text: { about: "Your therapy session" },
            })
          else m.change("texts", `t${String(i < place ? i : i - 1)}`)
        const first = value(await run())
        expect(first.items).toHaveLength(CHANGES_MOST)
        expect(first).not.toHaveProperty("more")
        const pages = [first, ...(await pagesOf(made, first.bookmark))]
        answers.push(pages.map(apart))
      }
      expect(answers[1]).toEqual(answers[0])
    }
  )

  it.each([
    ["in time", 0],
    ["when core is slow", 9_000],
  ])(
    "goes on past many in a row that only their texts show to be private, %s",
    async (_case, ms) => {
      const made = mac({
        lines: [line("area:texts", 60, ["sensitive"]), line("area:email", 100)],
      })
      const { m, run, context } = made
      let { bookmark } = value(await run())
      for (let i = 0; i < 120; i += 1)
        m.change("texts", `own${String(i)}`, {
          text: { about: "Your therapy session" },
        })
      m.change("texts", "t1")
      m.change("email", "m1")
      const { work } = context()
      const slow = workOf((job, options) => {
        m.now += ms
        return work?.ask(job, options) ?? Promise.reject(new Error("no core"))
      })
      const all: unknown[] = []
      for (let page = 0; page < 12; page += 1) {
        const answer = value(await run(bookmark, { work: slow }))
        all.push(...answer.items)
        ;({ bookmark } = answer)
      }
      expect(all).toHaveLength(122)
    }
  )

  it("gives nothing of a later area while an earlier one has more to read", async () => {
    const made = mac(PRIVATE)
    const { m, run } = made
    const { bookmark } = value(await run())
    for (let i = 0; i < 45; i += 1) m.change("docs", `d${String(i)}`)
    for (let i = 0; i < 20; i += 1) m.change("email", `m${String(i)}`)
    for (let i = 0; i < 200; i += 1)
      m.change("email", `b${String(i)}`, { from: "bea@example.org" })
    for (let i = 20; i < 40; i += 1) m.change("email", `m${String(i)}`)
    const [first] = await pagesOf(made, bookmark)
    expect(first?.items.map(({ area }) => area)).toEqual([
      ...Array.from({ length: 40 }, () => "email"),
      ...Array.from({ length: 10 }, () => "docs"),
    ])
  })

  it("says that there is more while time ran out on those that waited", async () => {
    const made = mac(HIDES)
    const { m, run, context, rows } = made
    const { bookmark } = value(await run())
    for (let i = 0; i < 120; i += 1)
      m.change("email", `b${String(i)}`, { from: "bea@example.org" })
    for (let i = 0; i < 60; i += 1) m.change("email", `m${String(i)}`)
    const first = value(await run(bookmark))
    const second = value(await run(first.bookmark))
    expect(said(second)).toHaveLength(10)
    // Most of them were closed since, and core is slow.
    for (let i = 0; i < 120; i += 1)
      if (i % 10 > 0)
        rows.set(`email b${String(i)}`, {
          ...(rows.get(`email b${String(i)}`) as Row),
          from: "ada@example.com",
          text: { about: "No longer Bea's" },
        })
    const { work } = context()
    const slow = workOf((job, options) => {
      if (job.kind === "changes") m.now += 15_000
      return work?.ask(job, options) ?? Promise.reject(new Error("no core"))
    })
    const third = value(await run(second.bookmark, { work: slow }))
    expect(third.more).toBe(true)
    const rest = await pagesOf(made, third.bookmark)
    expect([third, ...rest].flatMap(said)).toHaveLength(120)
  })

  it("gives one that waited once when it changes to one with a date, or goes, before its turn", async () => {
    const made = mac(HIDES)
    const { m, run } = made
    const from = "bea@example.org"
    const { bookmark } = value(await run())
    m.change("email", "b1", { from })
    m.change("email", "b2", { from })
    for (let i = 0; i < 70; i += 1) m.change("email", `m${String(i)}`)
    const first = value(await run(bookmark))
    m.change("email", "b1")
    m.remove("email", "b2")
    const pages = [first, ...(await pagesOf(made, first.bookmark))]
    const all = pages.flatMap(said)
    expect(all.filter((about) => about === "About b1")).toHaveLength(1)
    expect(all).toHaveLength(71)
    // And no page tells that one of them waited.
    expect(pages.map(({ items }) => items.length)).toEqual([50, 21, 0])
  })

  it("gives those that waited over several pages too, with what changed meanwhile, each as it is", async () => {
    const made = mac(HIDES)
    const { m, run } = made
    const from = "bea@example.org"
    const start = value(await run()).bookmark
    for (let i = 0; i < 130; i += 1)
      m.change("email", `m${String(i)}`, i % 2 === 0 ? { from } : {})
    const first = value(await run(start))
    expect(first.items.every((item) => item["at"] !== "[hidden]")).toBe(true)
    // One that waits changes again, one is deleted, and one is closed.
    m.change("email", "m0", {
      from,
      text: { who: "Bea", about: "Again m0" },
    })
    m.remove("email", "m2")
    m.change("email", "new")
    const rest = await pagesOf(made, first.bookmark)
    const all = [...said(first), ...rest.flatMap(said)]
    const expected = [
      "Again m0",
      "About new",
      ...Array.from({ length: 127 }, (_, i) => `About m${String(i + 3)}`),
      "About m1",
    ]
    expect(all.sort()).toEqual(expected.sort())
    expect(value(await run(rest.at(-1)?.bookmark)).items).toEqual([])
  })

  it("asks for texts in jobs of at most 20, together", async () => {
    const { m, run } = mac(only("email"))
    for (let i = 0; i < 55; i += 1) m.change("email", `m${String(i)}`)
    expect(value(await run()).items).toHaveLength(CHANGES_MOST)
    const asked = m.jobs.flatMap((job) =>
      job.kind === "look_texts" ? [job.items.length] : []
    )
    // One more than it gives, to know whether that would have a date.
    expect(asked).toEqual([20, 20, 11])
  })

  it("stops before an answer grows too long, just before the first it left out", async () => {
    const { m, run } = mac(only("email"))
    const long = { text: "word ".repeat(2000) }
    for (let i = 0; i < 12; i += 1)
      m.change("email", `m${String(i)}`, {
        text: { about: `Letter ${String(i)}`, ...long },
      })
    const first = value(await run())
    expect(JSON.stringify(first).length).toBeLessThan(ANSWER_MOST + 2000)
    expect(first.more).toBe(true)
    const second = value(await run(first.bookmark))
    expect([...said(first), ...said(second)]).toEqual(
      Array.from({ length: 12 }, (_, i) => `Letter ${String(i)}`)
    )
    const third = value(await run(second.bookmark))
    expect(third).toMatchObject({ items: [] })
    expect(third).not.toHaveProperty("more")
  })

  it("gives an item once that changed again between two pages of one call", async () => {
    const { m, run, context } = mac(PRIVATE)
    m.change("email", "m1", { text: { about: "Before" } })
    for (let i = 0; i < CHANGES_MOST; i += 1)
      m.change("email", `b${String(i)}`, { from: "bea@example.org" })
    const { work } = context()
    const moved = workOf((job, options) => {
      if (job.kind === "changes" && m.jobs.length === 1)
        m.change("email", "m1", { text: { about: "After" } })
      return work?.ask(job, options) ?? Promise.reject(new Error("no core"))
    })
    const first = value(await run(undefined, { work: moved }))
    expect(said(first)).toEqual(["After"])
    expect(value(await run(first.bookmark)).items).toEqual([])
  })

  it("stops in time with what it has when core is slow, and goes on from there", async () => {
    const { m, run, context } = mac(PRIVATE)
    m.change("email", "m1")
    for (let i = 0; i < CHANGES_MOST * 2; i += 1)
      m.change("email", `b${String(i)}`, { from: "bea@example.org" })
    m.change("email", "m2")
    const { work } = context()
    const waits: number[] = []
    const slow = workOf((job, options) => {
      waits.push(options?.timeoutMs ?? 0)
      m.now += 18_000
      return work?.ask(job, options) ?? Promise.reject(new Error("no core"))
    })
    const first = value(await run(undefined, { work: slow }))
    expect(said(first)).toEqual(["About m1"])
    // A Mac without the closed ones would have had the time.
    expect(first).not.toHaveProperty("more")
    // Facts, facts again, and texts, each within what is left of the call's 50 seconds.
    expect(waits).toEqual([12_000, 12_000, 14_000])
    expect(said(value(await run(first.bookmark)))).toEqual(["About m2"])
  })
})

describe("events and reminders", () => {
  it("does not call an event new because the days moved on, unless it was made since", async () => {
    const { m, run } = mac(only("calendar"))
    const later = event("e2", NOW + 14 * DAY + HOUR)
    m.events = [event("e1", NOW + 13 * DAY), later]
    const first = value(await run())
    expect(said(first)).toEqual(["Event e1"])
    m.now = NOW + DAY
    m.events.push(
      event("e3", NOW + 14 * DAY + 2 * HOUR, { modifiedAt: iso(NOW + HOUR) }),
      event("e4", NOW + 14 * DAY + 3 * HOUR, { modifiedAt: null })
    )
    const second = value(await run(first.bookmark))
    expect(said(second)).toEqual(["Event e3"])
    // It is known from then on, so a change to it is news.
    later.title = "Moved upstairs"
    const third = value(await run(second.bookmark))
    expect(said(third)).toEqual(["Moved upstairs"])
    // One that only came nearer was never given, so nobody is told that it went.
    m.events = m.events.filter(({ id }) => id !== "e4")
    expect(value(await run(third.bookmark)).items).toEqual([])
  })

  it("does not call an event gone that ended, only one that was taken away", async () => {
    const { m, run } = mac(only("calendar"))
    m.events = [
      event("e1", NOW + HOUR),
      event("e2", NOW + 16 * HOUR),
      event("e3", NOW + 3 * HOUR),
    ]
    const first = value(await run())
    const refs = new Map(first.items.map((item) => [item["id"], item["ref"]]))
    m.now = NOW + 13 * DAY
    m.events = m.events.filter(({ id }) => id !== "e2")
    const second = value(await run(first.bookmark))
    expect(second.items).toEqual([
      { area: "calendar", ref: refs.get("e2"), gone: true },
    ])
    expect(value(await run(second.bookmark)).items).toEqual([])
  })

  it("says when an event was moved out of the days it looks at, and to what time", async () => {
    const { m, run } = mac(only("calendar"))
    const [up, back] = [event("e1", NOW + DAY), event("e2", NOW + 2 * DAY)]
    m.events = [up, back]
    let { bookmark } = value(await run())
    m.now = NOW + HOUR
    const moved = iso(NOW + 16 * DAY)
    Object.assign(up, { start: moved, end: iso(NOW + 16 * DAY + HOUR) })
    Object.assign(back, {
      start: iso(NOW - DAY),
      end: iso(NOW - DAY + HOUR),
      modifiedAt: iso(NOW + HOUR / 2),
    })
    const after = value(await run(bookmark))
    expect(after.items).toMatchObject([
      { id: "e2", start: iso(NOW - DAY) },
      { id: "e1", start: moved },
    ])
    ;({ bookmark } = after)
    for (let day = 1; day < 20; day += 3) {
      m.now = NOW + day * DAY
      const next = value(await run(bookmark))
      expect(next.items).toEqual([])
      ;({ bookmark } = next)
    }
  })

  it("invariant: does not tell by the order of those that are gone when they were", async () => {
    const answers: string[] = []
    for (const order of [
      [1, 2, 3, 4, 5],
      [5, 3, 1, 4, 2],
    ]) {
      const { m, run } = mac({
        lines: [
          line("area:calendar", 100, ["when"]),
          line("area:email", 100, ["when"]),
        ],
      })
      m.events = order.map((day, i) => event(`e${String(i)}`, NOW + day * HOUR))
      m.events.sort((a, b) => a.start.localeCompare(b.start))
      let { bookmark } = value(await run())
      for (const i of order) m.change("email", `m${String(i)}`)
      ;({ bookmark } = value(await run(bookmark)))
      m.events = []
      for (const i of order) m.remove("email", `m${String(i)}`)
      const answer = value(await run(bookmark))
      expect(said(answer)).toEqual(Array.from({ length: 10 }, () => "gone"))
      answers.push(apart(answer))
    }
    expect(answers[1]).toBe(answers[0])
  })

  it("says that one is gone though another could not be found for four weeks", async () => {
    const { m, run } = mac(only("calendar"))
    m.events = [event("e1", NOW + 2 * DAY)]
    let { bookmark } = value(await run())
    m.skipped = 1
    for (const [day, events] of [
      [10, []],
      [19, [event("e2", NOW + 30 * DAY, { modifiedAt: iso(NOW + 12 * DAY) })]],
      [27, []],
    ] as const) {
      m.now = NOW + day * DAY
      m.events = [...events]
      ;({ bookmark } = value(await run(bookmark)))
    }
    m.now = NOW + 29 * DAY
    m.skipped = 0
    expect(value(await run(bookmark)).items).toMatchObject([{ gone: true }])
  })

  it("gives an event again that was moved far off and called gone, once it is near", async () => {
    const { m, run } = mac(only("calendar"))
    const far = event("e1", NOW + DAY)
    m.events = [far]
    let { bookmark } = value(await run())
    m.now = NOW + HOUR
    Object.assign(far, {
      start: iso(NOW + 60 * DAY),
      end: iso(NOW + 60 * DAY + HOUR),
      modifiedAt: iso(NOW + HOUR / 2),
    })
    const gone = value(await run(bookmark))
    expect(said(gone)).toEqual(["gone"])
    ;({ bookmark } = gone)
    for (const [day, items] of [
      [20, []],
      [40, []],
      [50, ["Event e1"]],
      [51, []],
    ] as const) {
      m.now = NOW + day * DAY
      const next = value(await run(bookmark))
      expect(said(next)).toEqual(items)
      ;({ bookmark } = next)
    }
  })

  it("says that one is gone once a read is whole again, however many were not", async () => {
    const { m, run } = mac(only("calendar", "todos"))
    m.events = [event("over", NOW + HOUR), event("e1", NOW + 9 * DAY)]
    m.reminders = [reminder("r1", "Call Ada")]
    let { bookmark } = value(await run())
    m.events.pop()
    m.reminders = []
    m.skipped = 1
    for (const day of [1, 8, 15]) {
      m.now = NOW + day * DAY
      const next = value(await run(bookmark))
      expect(next.items).toEqual([])
      ;({ bookmark } = next)
    }
    m.skipped = 0
    const whole = value(await run(bookmark))
    expect(said(whole)).toEqual(["gone", "gone"])
    expect(whole.items.map(({ area }) => area).sort()).toEqual([
      "calendar",
      "todos",
    ])
    expect(value(await run(whole.bookmark)).items).toEqual([])
  })

  it("does not guess what became of an event after four weeks away, or when a read is not whole", async () => {
    const { m, run } = mac(only("calendar", "todos"))
    m.events = [event("e1", NOW + HOUR), event("e2", NOW + 2 * DAY)]
    m.reminders = [reminder("r1", "Call Ada")]
    const { bookmark } = value(await run())
    m.events = []
    m.reminders = []
    m.skipped = 1
    expect(value(await run(bookmark)).items).toEqual([])
    m.skipped = 0
    expect(value(await run(bookmark)).items).toHaveLength(3)
    m.now = NOW + 29 * DAY
    expect(value(await run(bookmark)).items).toMatchObject([
      { area: "todos", gone: true },
    ])
  })

  it("invariant: says nothing when a whole calendar is hidden, nor when one of its events goes", async () => {
    const { m, run } = mac({
      lines: [line("area:calendar", 100, ["sensitive"])],
    })
    m.events = [event("e1", NOW + DAY), event("e2", NOW + DAY)]
    const first = value(await run())
    expect(first.items).toHaveLength(2)
    m.calendars = [{ id: "c1", title: "Therapy", writable: true }]
    const second = value(await run(first.bookmark))
    m.events = [event("e1", NOW + DAY)]
    const third = value(await run(second.bookmark))
    const older = value(await run(first.bookmark))
    expect([second, third, older].map(apart)).toEqual([
      '{"items":[],"bookmark":""}',
      '{"items":[],"bookmark":""}',
      '{"items":[],"bookmark":""}',
    ])
  })

  it("says nothing of a change in a part that is hidden", async () => {
    const { m, run } = mac({ lines: [line("area:calendar", 100, ["when"])] })
    m.events = [event("e1", NOW + DAY)]
    const { bookmark } = value(await run())
    m.events = [event("e1", NOW + 2 * DAY, { notes: "Bring a hat" })]
    expect(value(await run(bookmark)).items).toEqual([])
    m.events = [event("e1", NOW + 2 * DAY, { title: "Lunch" })]
    expect(said(value(await run(bookmark)))).toEqual(["Lunch"])
  })

  it("names Calendar and Reminders when they cannot be read, and misses nothing for it", async () => {
    const { m, run } = mac(EVERY)
    m.events = [event("e1", NOW + DAY)]
    m.reminders = [reminder("r1", "Call Ada")]
    const first = value(await run())
    m.now = NOW + HOUR
    m.appleAway = true
    m.events = []
    m.reminders = [reminder("r1", "Call Bea")]
    m.change("email", "m1")
    const second = value(await run(first.bookmark))
    expect(said(second)).toEqual(["About m1"])
    expect(second.stillSyncing).toEqual([
      { connector: APPLE_CONNECTOR, lastSyncedAt: iso(NOW) },
    ])
    m.appleAway = false
    const third = value(await run(second.bookmark))
    expect(said(third)).toEqual(["Call Bea", "gone"])
    expect(third).not.toHaveProperty("stillSyncing")
    m.appleAway = true
    expect(value(await run()).stillSyncing).toEqual([
      { connector: APPLE_CONNECTOR },
    ])
  })

  it("goes on without them when they do not answer in time", async () => {
    const { m, run } = mac(only("calendar", "email"))
    m.change("email", "m1")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const asked = run(undefined, {
        dataPlane: () => new Promise<Reply>(() => undefined),
      })
      await vi.advanceTimersByTimeAsync(LIVE_TIMEOUT_MS)
      const answer = value(await asked)
      expect(said(answer)).toEqual(["About m1"])
      expect(answer.stillSyncing).toEqual([{ connector: APPLE_CONNECTOR }])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("what eido has not caught up with", () => {
  it("is named with when it was last read, only for what is open", async () => {
    const { m, run } = mac(only("email", "calendar"))
    m.sources = [
      {
        connector: "gmail",
        areas: ["email"],
        syncing: true,
        lastSyncedAt: iso(NOW - DAY),
      },
      { connector: "proton-mail-bridge", areas: ["email"], syncing: false },
      { connector: "messages", areas: ["texts"], syncing: true },
      // The gate reads events itself, so what core has of them says nothing here.
      { connector: APPLE_CONNECTOR, areas: ["calendar"], syncing: true },
    ]
    expect(value(await run()).stillSyncing).toEqual([
      { connector: "gmail", lastSyncedAt: iso(NOW - DAY) },
    ])
  })
})

describe("when core does not answer", () => {
  const FAILED = {
    outcome: "failed",
    message: "eido cannot answer this right now",
  }

  it("says so, and the bookmark still holds", async () => {
    const { m, run, rows } = mac(EVERY)
    const { bookmark } = value(await run())
    m.change("email", "m1")
    const away = () => Promise.reject(new WorkUnavailable("late"))
    m.reply = away
    expect(await run(bookmark)).toEqual(FAILED)
    m.reply = (job) =>
      job.kind === "changes" ? Promise.resolve({ failed: true }) : away()
    expect(await run(bookmark)).toEqual(FAILED)
    m.reply = undefined
    // It gave its facts, then started again and knows of none of the items.
    m.between = () => rows.clear()
    m.change("email", "m1")
    expect(await run(bookmark)).toEqual(FAILED)
    // The same when it knows one of them, reported after that.
    m.between = () => rows.delete("email m1")
    m.change("email", "m1")
    m.change("email", "m2")
    expect(await run(bookmark)).toEqual(FAILED)
    m.between = () => undefined
    m.change("email", "m1")
    expect(said(value(await run(bookmark)))).toEqual(["About m2", "About m1"])
  })

  it("does not matter to a party that is given only events", async () => {
    const { m, run } = mac(only("calendar"))
    m.events = [event("e1", NOW + DAY)]
    m.reply = () => Promise.reject(new WorkUnavailable("late"))
    expect(said(value(await run()))).toEqual(["Event e1"])
  })

  it("keeps what it had when only a later page fails, or the list was made again meanwhile", async () => {
    for (const fail of [
      (m: { reply?: unknown; feed: string }) => {
        m.feed = OTHER_FEED
      },
      (m: { reply?: unknown }) => {
        m.reply = (job: WorkJob) =>
          Promise.resolve(
            job.kind === "look_texts"
              ? { items: [{ id: "m1", about: "About m1" }] }
              : { failed: true }
          )
      },
    ]) {
      const { m, run, context } = mac(PRIVATE)
      m.change("email", "m1")
      for (let i = 0; i < CHANGES_MOST; i += 1)
        m.change("email", `b${String(i)}`, { from: "bea@example.org" })
      const { work } = context()
      const broken = workOf(async (job, options) => {
        const answer = await work?.ask(job, options)
        if (m.jobs.length === 1) fail(m)
        return answer
      })
      const first = value(await run(undefined, { work: broken }))
      expect(said(first)).toEqual(["About m1"])
      expect(first).not.toHaveProperty("more")
    }
  })

  it("keeps the place of an area core leaves out of its answer", async () => {
    const { m, run } = mac(only("email", "texts"))
    m.change("texts", "c0", { at: NOW - 40 * DAY })
    m.reply = () => Promise.resolve({ feed: FEED, areas: [], sources: [] })
    const first = value(await run())
    expect(first.items).toEqual([])
    m.reply = undefined
    m.change("email", "m1")
    // Nothing was read of either, so both start afresh, without what is old.
    expect(said(value(await run(first.bookmark)))).toEqual(["About m1"])
  })
})

describe("what is kept", () => {
  it("invariant: holds no bookmark, id or word of an item in the database or the log", async () => {
    const { m, run } = mac(EVERY)
    m.change("email", "msg-id-1", {
      text: {
        who: "Ada Byron",
        about: "The survey",
        text: "The hull is sound",
      },
    })
    m.todo("todo-id-1", "Buy stamps")
    m.events = [event("event-id-1", NOW + DAY, { title: "Dentist" })]
    m.reminders = [reminder("reminder-id-1", "Water plants")]
    const first = value(await run())
    expect(first.items).toHaveLength(4)
    const second = value(await run(first.bookmark))
    const tables = ["bookmarks", "shown", "change_key"].map((name) =>
      m.s.db.prepare(`SELECT * FROM assistant_${name}`).all()
    )
    const kept = JSON.stringify(tables) + loggedText(m.s.db)
    // What stands there in place of each, so that an empty table does not pass for a clean one.
    for (const { ref } of first.items) expect(kept).toContain(ref)
    expect(kept).not.toMatch(
      /-id-1|Ada|Byron|survey|hull|stamps|Dentist|plants|Errands|Home/
    )
    for (const { bookmark } of [first, second])
      expect(kept).not.toContain(bookmark)
    for (const when of [NOW + DAY, NOW + DAY + HOUR])
      expect(kept).not.toContain(iso(when))
  })

  it("logs one look, with how many items went out", async () => {
    const { m, run } = mac(only("email"))
    m.change("email", "m1")
    m.change("email", "m2")
    const before = auditRows(m.s.db).length
    await run()
    expect(auditRows(m.s.db).slice(before)).toMatchObject([
      { actor: "gate", action: "assistant.looked.changes", target: "items:2" },
    ])
  })

  it("forgets after three months that a party was given an item", async () => {
    const { m, run } = mac(only("email"))
    m.change("email", "m1")
    let { bookmark } = value(await run())
    m.now = NOW + 60 * DAY
    m.change("email", "m2")
    ;({ bookmark } = value(await run(bookmark)))
    m.now = NOW + (SHOWN_DAYS + 1) * DAY
    ;({ bookmark } = value(await run(bookmark)))
    m.remove("email", "m1")
    m.remove("email", "m2")
    expect(said(value(await run(bookmark)))).toEqual(["gone"])
  })
})

describe("the call", () => {
  it.each([[{ bookmark: 7 }], [{ bookmark: "" }], [{ since: "today" }]])(
    "refuses %j before it reads anything",
    async (args) => {
      const { m, context } = mac(EVERY)
      const own = context()
      const [offer] = offeredTools(m.s.db, ASSISTANT_SURFACES, own).filter(
        ({ tool }) => tool.name === "changes_since"
      )
      await expect(offer?.tool.run(args, own)).rejects.toThrow(ArgumentError)
      expect(m.jobs).toEqual([])
    }
  )

  it("tells core who asks and by which rules, so it judges no more than those need", async () => {
    const topic = (id: string, areas: GateAccessGroup["areas"]) => ({
      id,
      kind: "topic" as const,
      name: id,
      match: [],
      about: `about ${id}`,
      areas,
    })
    const { m, run } = mac({
      groups: [
        topic("boats", ["email", "docs"]),
        topic("loans", ["money"]),
        topic("chores", ["todos"]),
      ],
      ...only("email", "docs", "todos"),
    })
    await run()
    expect(m.jobs).toEqual([
      {
        kind: "changes",
        areas: [{ area: "email" }, { area: "docs" }, { area: "todos" }],
        days: FIRST_DAYS,
        limit: CHANGES_MOST,
        party: "claude",
        layers: accessState(m.s.db).layers,
      },
    ])
  })
})
