import type { DatabaseSync } from "node:sqlite"
import {
  validateGateAssistantChanges,
  validateGateAssistantSources,
} from "@eido/schemas"
import type { GateAssistantChanges, GateThingsTodoItem } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  chatWith,
  MIRA_CHAT,
  namePeople,
  syncTexts,
  text,
  TOBIN,
  TOBIN_CHAT,
} from "../connectors/messages/messages.test-support"
import { createGmailClient } from "../connectors/gmail/client"
import {
  createFakeGmail,
  rfc822,
} from "../connectors/gmail/fake-gmail.test-support"
import { indexGmailMessages } from "../connectors/gmail/sync"
import {
  syncBegan,
  syncBehind,
  syncEnded,
  syncOff,
} from "../connectors/sync-runs"
import { mail, sha } from "../context/context.test-support"
import type { MailSpec } from "../context/context.test-support"
import { UNREAD_MIME } from "../connectors/mail/parse"
import { ingestBatch } from "../index/ingest"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { createProfileStore } from "../profile/store"
import { SENSITIVE_TERMS } from "../propose/sensitivity"
import {
  asGate,
  lastSeen,
  fakeModel,
  layer,
  line,
  nothingUnasked,
  topicGroup,
} from "./access.test-support"
import type { FakeModel } from "./access.test-support"
import { createAhead } from "./ahead"
import type { Ahead } from "./ahead"
import { createChanges } from "./changes"
import type { ChangesDeps, ChangesJob } from "./changes"
import { createFacts } from "./facts"
import type { FactsDeps } from "./facts"
import { awaitedItems, feedId, lastChange } from "./feed"
import { createLook } from "./look"
import { createUnitReader } from "./units"

const NOW = Date.parse("2030-01-10T12:00:00.000Z")
const MINUTE = 60_000
const never = new AbortController().signal
/** The rules open every area, and mails about boats a little further. */
const rules = layer(
  [
    line("area:email", 45),
    line("area:texts", 45),
    line("area:docs", 45),
    line("area:money", 45),
    line("area:todos", 45),
    line("group:boats", 60),
  ],
  [topicGroup("boats", "Boats", ["email"])]
)

/** Who asks, by those rules. */
const asker = { party: "claude", layers: [rules] }

/** The sources core is set up to read, and how often it does. */
const every = () =>
  new Map([
    ["gmail", 5 * MINUTE],
    ["simplefin", 6 * 60 * MINUTE],
    ["apple-eventkit", 5 * MINUTE],
    ["messages", MINUTE],
  ])

let db: DatabaseSync
let entityId: string
const open: Ahead[] = []

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((ahead) => ahead.stop()))
})

const letters = (...specs: (Partial<MailSpec> & { id: string })[]): string[] =>
  addDocs(
    db,
    specs.map((spec) => ({
      ...mail({
        date: "2030-01-05T08:00:00.000Z",
        body: `The survey of boat ${spec.id} is booked.`,
        subject: `Note ${spec.id}`,
        ...spec,
      }),
      entityId,
    }))
  )

/** A version of a Drive file, or its removal. */
function drive(ref: string, version: string | null, body = "Plans."): void {
  const sha256 = version === null ? null : sha(version)
  ingestBatch(db, {
    connector: "drive",
    stream: "files",
    documents:
      sha256 === null
        ? []
        : [
            {
              sha256,
              source: "drive",
              sourceRef: ref,
              mime: "text/plain",
              title: ref,
              body,
              occurredAt: "2030-01-06T08:00:00.000Z",
              entityId,
              ...(body === "" ? {} : { pages: [{ page: 1, text: body }] }),
            },
          ],
    heads: [{ source: "drive", sourceRef: ref, sha256 }],
    nextCursor: "c",
  })
}

const todo = (
  id: string,
  over: Partial<GateThingsTodoItem> = {}
): GateThingsTodoItem => ({
  id,
  name: `Do ${id}`,
  status: "open",
  notes: "The key is under the mat.",
  tags: [],
  area: null,
  project: null,
  dueDate: null,
  activationDate: null,
  modificationDate: "2030-01-07",
  creationDate: "2030-01-01",
  ...over,
})
const putTodo = (item: GateThingsTodoItem): void => {
  db.prepare(
    "INSERT INTO things_todo_now (todo_id, item_json) VALUES (?, ?) ON CONFLICT DO UPDATE SET item_json = excluded.item_json"
  ).run(item.id, JSON.stringify(item))
}
function pay(id: string, cents: number, at = "2030-01-08T00:00:00.000Z"): void {
  db.exec(
    "INSERT OR IGNORE INTO accounts (id, connector, name, currency) VALUES ('acc', 'simplefin', 'Everyday', 'USD')"
  )
  db.prepare(
    `INSERT INTO transactions (id, account_id, entity_id, posted_at, amount_cents, currency, description, raw_json, ingested_at)
     VALUES (?, 'acc', ?, ?, ?, 'USD', 'Cafe', '{}', 'now')
     ON CONFLICT DO UPDATE SET amount_cents = excluded.amount_cents`
  ).run(id, entityId, at, cents)
}

function setUp(
  model: FakeModel | undefined = fakeModel(),
  over: Partial<FactsDeps & Pick<ChangesDeps, "sources" | "lateMs">> = {}
) {
  const clock = { now: NOW }
  const reader = createUnitReader(db, () => new Set(), nothingUnasked)
  const deps: FactsDeps = {
    db,
    reader,
    model: () =>
      model === undefined
        ? Promise.reject(new Error("local model is not configured"))
        : Promise.resolve(model),
    opensArea: () => true,
    textsCurrent: () => true,
    wanted: () => undefined,
    words: () => ({ terms: SENSITIVE_TERMS, flags: [] }),
    now: () => clock.now,
    ...over,
  }
  const facts = createFacts(deps)
  const seen = lastSeen()
  const { changes, sources } = createChanges({
    ...deps,
    facts,
    sources: over.sources ?? (() => new Map()),
    ...(over.lateMs === undefined ? {} : { lateMs: over.lateMs }),
  })
  const run = async (job: Partial<ChangesJob>, signal = never) => {
    const answer = await changes(
      {
        kind: "changes",
        feed: feedId(db),
        areas: [{ area: "email" }],
        days: 30,
        limit: 50,
        ...asker,
        ...job,
      },
      signal
    )
    const checked = validateGateAssistantChanges(answer)
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    seen.see(answer.areas.flatMap((area) => area.items.map(({ fact }) => fact)))
    return answer
  }
  return {
    run,
    sources,
    clock,
    deps,
    ...asGate(
      createLook({ ...deps, listed: () => ({ shown: [] }) }, facts),
      seen
    ),
  }
}

const page = (answer: GateAssistantChanges, index = 0) => {
  const found = answer.areas[index]
  if (found === undefined) throw new Error("no such area")
  return found
}
const ids = (answer: GateAssistantChanges, index = 0): string[] =>
  page(answer, index).items.map(({ id }) => id)
/** The places an answer leaves the gate at, as the next job names them. */
const next = (answer: GateAssistantChanges): ChangesJob["areas"] =>
  answer.areas.map(({ area, upTo, window }) => ({
    area,
    after: upTo,
    ...(window === undefined ? {} : { window }),
  }))

describe("changes", () => {
  it("gives each item that changed once, as it is now, and then nothing until it changes again", async () => {
    const every: ChangesJob["areas"] = [
      { area: "email" },
      { area: "docs" },
      { area: "texts" },
      { area: "money" },
      { area: "todos" },
    ]
    const { run } = setUp()
    const start = await run({ areas: every })
    expect(start.areas.flatMap(({ items }) => items)).toEqual([])

    const [a] = letters({ id: "a" })
    drive("plan", "v1")
    drive("plan", "v2", "Newer plans for the boat.")
    drive("list", "l1")
    drive("list", null)
    await syncTexts(db, entityId, [
      text("g1", "2030-01-09T09:00:00Z", "Are you there?"),
    ])
    await syncTexts(db, entityId, [
      text("g2", "2030-01-09T10:00:00Z", "Hello?"),
    ])
    pay("x1", -450)
    pay("x1", -550)
    putTodo(todo("t1"))
    putTodo(todo("t1", { status: "completed" }))
    putTodo(todo("t2"))
    db.exec("UPDATE things_todo_now SET gone = 1 WHERE todo_id = 't2'")

    const first = await run({ areas: next(start) })
    expect(ids(first, 0)).toEqual([a])
    expect(page(first, 0).items[0]?.fact).toMatchObject({
      id: a,
      matches: { unjudged: [] },
      // No rule hides what is sensitive, so nobody asked the model.
      sensitive: true,
    })
    expect(page(first, 1).items).toMatchObject([
      // The id of the first version, with the text of the last.
      { id: sha("v1"), fact: { id: sha("v1"), length: 25 } },
      { id: sha("l1"), gone: true },
    ])
    expect(page(first, 2).items).toHaveLength(1)
    expect(page(first, 2).items[0]?.fact?.length).toBeGreaterThan(20)
    expect(page(first, 3).items).toHaveLength(1)
    expect(page(first, 4).items).toMatchObject([
      { id: "t1", todo: { status: "completed" } },
      { id: "t2", gone: true },
    ])
    // What identifies a chat, what is in a text and what was paid stay in core.
    expect(JSON.stringify(first.areas.slice(2))).not.toMatch(
      /Hello|Mira|Cafe|;-;/u
    )
    expect(first.areas.every(({ more }) => !more)).toBe(true)
    expect(first.areas.map(({ upTo }) => upTo)).toEqual(
      every.map(() => lastChange(db))
    )

    const second = await run({ areas: next(first) })
    expect(second.areas.flatMap(({ items }) => items)).toEqual([])
    expect(second.feed).toBe(first.feed)

    drive("plan", "v3")
    await syncTexts(
      db,
      entityId,
      [],
      [] // The conversation left the owner's list.
    )
    const third = await run({ areas: next(second) })
    expect(ids(third, 0)).toEqual([])
    expect(page(third, 1).items).toMatchObject([{ id: sha("v1") }])
    // Nobody is told that the owner closed it, or that anything was there.
    expect(page(third, 2).items).toEqual([])
  })

  it("gives the items at the places it is asked for, in that order, and none that moved on", async () => {
    const [a, b, c] = letters({ id: "a" }, { id: "b" }, { id: "c" })
    drive("f1", "v1")
    const { run } = setUp()
    const first = await run({
      areas: [{ area: "email" }, { area: "docs" }],
    })
    const seqs = new Map(page(first).items.map(({ id, seq }) => [id, seq]))
    const [file] = page(first, 1).items
    const at = (...asked: (string | undefined)[]) =>
      asked.map((id = "") => seqs.get(id) ?? 0)
    const { upTo } = page(first)
    const answer = await run({
      areas: [
        { area: "email", after: upTo, again: at(c, a) },
        // Of its own area alone.
        { area: "docs", after: upTo, again: [...at(b), file?.seq ?? 0] },
      ],
    })
    expect(ids(answer)).toEqual([c, a])
    expect(page(answer)).toMatchObject({ upTo, more: true, again: 2 })
    expect(ids(answer, 1)).toEqual([file?.id])
    expect(page(answer, 1).again).toBe(2)

    drive("f1", "v2")
    const later = await run({
      areas: [{ area: "docs", after: upTo, again: [file?.seq ?? 0] }],
    })
    expect(page(later)).toMatchObject({ items: [], again: 1 })
    const few = await run({
      areas: [{ area: "email", after: upTo, again: at(a, b, c) }],
      limit: 2,
    })
    expect(ids(few)).toEqual([a, b])
    expect(page(few).again).toBe(2)
  })

  it("reports what look_texts then gives, by the same id", async () => {
    await syncTexts(db, entityId, [
      text("g1", "2030-01-09T09:00:00Z", "Are you there?"),
    ])
    const [a] = letters({ id: "a" })
    const { run, texts } = setUp()
    const answer = await run({ areas: [{ area: "texts" }, { area: "email" }] })
    const day = page(answer).items[0]?.fact?.id
    const { items } = await texts(
      {
        kind: "look_texts",
        items: [day, a].map((id = "") => ({
          id,
          part: "every",
          cap: 0,
          hide: [],
        })),
      },
      never
    )
    expect(items).toMatchObject([
      { id: day, text: expect.stringContaining("Are you there?") as string },
      { id: a, text: "The survey of boat a is booked." },
    ])
  })

  it("invariant: gives the facts a look gives, so the rules decide alike in both", async () => {
    await syncTexts(db, entityId, [
      text("g1", "2030-01-09T09:00:00Z", "Are you there?"),
    ])
    letters({ id: "a" })
    drive("f1", "v1")
    pay("t1", 1200)
    const { run, look } = setUp()
    for (const area of ["email", "texts", "money", "docs"] as const) {
      const looked = await look(
        { kind: "look", area, days: 30, limit: 10, ...asker },
        never
      )
      expect(looked.items).toHaveLength(1)
      const answer = await run({ areas: [{ area }] })
      expect(page(answer).items.map(({ fact }) => fact)).toEqual(looked.items)
    }
  })

  it("keeps the name of a day of texts and of a payment when the item is gone", async () => {
    await syncTexts(db, entityId, [
      text("g1", "2030-01-09T09:00:00Z", "Are you there?"),
      text("g2", "2030-01-09T09:05:00Z", "Hello?"),
    ])
    pay("t1", 1200)
    const { run } = setUp()
    const areas = [{ area: "texts" as const }, { area: "money" as const }]
    const first = await run({ areas })
    const last = next(first)
    db.exec(`DELETE FROM transactions;
      DELETE FROM message_facts WHERE sha256 = (
        SELECT sha256 FROM document_text ORDER BY occurred_at LIMIT 1)`)
    const second = await run({ areas: last })
    expect(ids(second, 0)).toEqual(ids(first, 0))
    // The first text is what the rules go by, and it is another one now.
    expect(page(second).items[0]?.fact?.id).not.toBe(
      page(first).items[0]?.fact?.id
    )
    expect(page(second, 1).items).toMatchObject([
      { id: ids(first, 1)[0], gone: true },
    ])
  })

  it("invariant: gives a mail that eido could not read as a look does, by its headers alone", async () => {
    addDocs(db, [
      {
        ...mail({
          id: "odd",
          date: "2030-01-05T08:00:00.000Z",
          subject: "Nested without end",
          body: "Eido could not read this message.",
        }),
        mime: UNREAD_MIME,
        entityId,
      },
    ])
    const { run, look } = setUp()
    const { items } = page(await run({ areas: [{ area: "email" }] }))
    expect(items.map(({ id }) => id)).toEqual([sha("odd")])
    const looked = await look(
      { kind: "look", area: "email", days: 30, limit: 10, ...asker },
      never
    )
    expect(items.map(({ fact }) => fact)).toEqual(looked.items)
  })

  it("gives an item again that changed before its texts were asked for", async () => {
    pay("t1", -450)
    const { run, texts } = setUp()
    const first = await run({ areas: [{ area: "money" }] })
    const id = page(first).items[0]?.fact?.id ?? ""
    const job = {
      kind: "look_texts" as const,
      items: [{ id, part: "every" as const, cap: 0, hide: [] }],
    }
    // The name of its account is in its text, and is no change of the payment on the list.
    db.exec("UPDATE accounts SET name = 'Household'")
    expect((await texts(job, never)).items).toEqual([{ id, later: true }])
    const second = await run({ areas: next(first) })
    expect(ids(second)).toEqual(ids(first))
    expect((await texts(job, never)).items[0]?.text).toContain("Household")
    expect(ids(await run({ areas: next(second) }))).toEqual([])
  })

  it("invariant: gives no text of a file that could not be read when it was judged", async () => {
    drive("f1", "v1", "")
    const { run, texts } = setUp()
    const first = await run({ areas: [{ area: "docs" }] })
    const id = page(first).items[0]?.fact?.id ?? ""
    drive("f1", "v1", "The biopsy came back.")
    const job = {
      kind: "look_texts" as const,
      items: [{ id, part: "every" as const, cap: 0, hide: [] }],
    }
    expect((await texts(job, never)).items).toEqual([{ id, later: true }])
    const second = await run({ areas: next(first) })
    expect(ids(second)).toEqual(ids(first))
    expect((await texts(job, never)).items[0]?.text).toContain("biopsy")
  })

  it("starts over with the last days when the list is another one, whatever places were named", async () => {
    letters(
      { id: "old", date: "2029-11-20T08:00:00.000Z" },
      { id: "new", date: "2030-01-05T08:00:00.000Z" }
    )
    const { run } = setUp()
    const elsewhere = "00000000-0000-4000-8000-000000000001"
    for (const feed of [elsewhere, undefined]) {
      const answer = await run({
        ...(feed === undefined ? { feed } : { feed }),
        areas: [{ area: "email", after: lastChange(db) }],
      })
      expect(answer.feed).toBe(feedId(db))
      expect(ids(answer)).toEqual([sha("new")])
      expect(page(answer).window).toEqual({
        upTo: lastChange(db),
        since: "2029-12-11T12:00:00.000Z",
      })
    }
  })

  it("takes another name for the list when the gate has seen more of it than there is", async () => {
    letters({ id: "a" })
    const { run } = setUp()
    const before = feedId(db)
    const answer = await run({
      areas: [
        { area: "email", after: 99 },
        { area: "docs", after: 1 },
      ],
    })
    expect(answer.feed).not.toBe(before)
    expect(answer.feed).toBe(feedId(db))
    expect(ids(answer)).toEqual([sha("a")])
  })

  it("counts only the last days of what was there at the start, and everything after", async () => {
    letters(
      { id: "old", date: "2029-11-20T08:00:00.000Z" },
      { id: "n1" },
      { id: "n2" },
      { id: "n3" }
    )
    const { run } = setUp()
    const first = await run({ limit: 2 })
    expect(ids(first)).toEqual([sha("n1"), sha("n2")])
    expect(page(first)).toMatchObject({
      more: true,
      upTo: 3,
      window: { upTo: 4, since: "2029-12-11T12:00:00.000Z" },
    })
    // An old mail that only came in now is new to the owner too.
    letters({ id: "late", date: "2029-11-01T08:00:00.000Z" })
    const second = await run({ areas: next(first), limit: 2 })
    expect(ids(second)).toEqual([sha("n3"), sha("late")])
    expect(page(second)).toMatchObject({ more: false, upTo: 5 })
    // Where it began is kept: an item from then can be listed again later.
    expect(page(second).window).toEqual(page(first).window)
    // The gate is told which of them is here only for its date.
    expect(page(second).items.map(({ backlog }) => backlog)).toEqual([
      true,
      undefined,
    ])
  })

  it("invariant: gives the gate the notes of a to-do to go by, or what it needs of long ones", async () => {
    const said = {
      name: "Tell Ada about bluewhale77",
      project: "Cabin bluewhale77",
      tags: ["bluewhale77"],
    }
    const notes = "The guest password is bluewhale77 for the whole cabin."
    putTodo(todo("t1", { ...said, notes }))
    putTodo(todo("t2", { ...said, notes: `${notes} ${"鯨".repeat(12_000)}` }))
    const { run } = setUp()
    const answer = await run({ areas: [{ area: "todos" }] })
    expect(page(answer).items).toMatchObject([
      { todo: { ...said, notes } },
      {
        todo: {
          name: "Tell Ada about [hidden]",
          project: "Cabin [hidden]",
          tags: ["[hidden]"],
          notes: "",
        },
      },
    ])
  })

  it("says at once that an item is private by the owner's words", async () => {
    const therapist = "Ada, your therapist <ada@example.com>"
    letters(
      { id: "a", subject: "Your therapy session" },
      { id: "b" },
      { id: "c", from: therapist }
    )
    const { run } = setUp()
    const first = await run({
      layers: [layer([line("area:email", 45, ["sensitive"])])],
    })
    const sensitive = (answer: GateAssistantChanges) =>
      page(answer).items.map(({ fact }) => fact?.sensitive)
    expect(sensitive(first)).toEqual([true, false, true])
  })

  it("invariant: does not judge by its title a mail the party may have begun by stand-in", async () => {
    letters({ id: "a", subject: "Fence panel, Divorce Desk" })
    const apart = {
      items: [],
      titled: [
        {
          area: "email" as const,
          between: ["Fence panel, ", ""],
          since: "2030-01-04T08:00:00.000Z",
        },
      ],
    }
    const layers = [layer([line("area:email", 45, ["sensitive"])])]
    const { run } = setUp()
    const sensitive = async (job: Partial<ChangesJob>) =>
      page(await run({ layers, ...job })).items.map(
        ({ fact }) => fact?.sensitive
      )
    expect(await sensitive({})).toEqual([true])
    expect(await sensitive({ apart })).toEqual([false])
  })

  it("dates a to-do by its day, down to the time for the rest", async () => {
    putTodo(todo("before", { modificationDate: "2029-12-10" }))
    putTodo(todo("same", { modificationDate: "2029-12-11" }))
    putTodo(
      todo("made", { modificationDate: null, creationDate: "2029-12-01" })
    )
    letters(
      { id: "just-before", date: "2029-12-11T11:59:59.000Z" },
      { id: "at", date: "2029-12-11T12:00:00.000Z" }
    )
    const answer = await setUp().run({
      areas: [{ area: "todos" }, { area: "email" }],
    })
    expect(ids(answer, 0)).toEqual(["same"])
    expect(ids(answer, 1)).toEqual([sha("at")])
  })

  it("pages through more than fits, each item once and in order", async () => {
    const stored = letters(
      ...Array.from({ length: 7 }, (_, i) => ({ id: `m${String(i)}` }))
    )
    const { run } = setUp()
    const seen: string[] = []
    let areas: ChangesJob["areas"] = [{ area: "email" }]
    let more = true
    for (let i = 0; more && i < 10; i++) {
      const answer = await run({ areas, limit: 3 })
      seen.push(...ids(answer))
      more = page(answer).more
      areas = next(answer)
    }
    expect(seen).toEqual(stored)
    expect(more).toBe(false)
    // As many as asked for and nothing after them is no "more".
    expect(page(await run({ limit: 7 })).more).toBe(false)
  })

  it("never answers with more than the gate reads, and gets to the end all the same", async () => {
    const people = Array.from(
      { length: 60 },
      (_, i) => `Person${String(i)} ${"x".repeat(150)}`
    )
    const stored = letters(
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `m${String(i)}`,
        from: people[0],
        to: people,
      }))
    )
    drive("plan", "v1")
    const { run } = setUp()
    const seen: string[] = []
    let areas: ChangesJob["areas"] = [{ area: "email" }, { area: "docs" }]
    let pages = 0
    for (let more = true; more && pages < 20; pages++) {
      const answer = await run({ areas })
      expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(64 * 1024)
      seen.push(...ids(answer, 0))
      // The big ones leave the other area its room.
      if (pages === 0) expect(ids(answer, 1)).toEqual([sha("v1")])
      more = page(answer).more
      areas = next(answer)
    }
    expect(seen).toEqual(stored)
    expect(pages).toBeGreaterThan(1)
  })

  it("passes over an item that nobody can be given, and one that no answer holds", async () => {
    const crowd = Array.from({ length: 61 }, (_, i) => `Person${String(i)} Oak`)
    letters({ id: "crowd", to: crowd }, { id: "a" })
    putTodo(
      todo("huge", {
        name: "\u0001".repeat(500),
        tags: Array.from({ length: 100 }, () => "\u0001".repeat(100)),
      })
    )
    putTodo(todo("t1"))
    const answer = await setUp().run({
      areas: [{ area: "email" }, { area: "todos" }],
    })
    expect(ids(answer, 0)).toEqual([sha("a")])
    expect(ids(answer, 1)).toEqual(["t1"])
    expect(answer.areas.every(({ more }) => !more)).toBe(true)
  })

  it("invariant: leaves texts out while they may be of a conversation the owner closed", async () => {
    await syncTexts(db, entityId, [
      text("g1", "2030-01-09T09:00:00Z", "Are you there?"),
    ])
    let current = false
    const { run } = setUp(fakeModel(), { textsCurrent: () => current })
    const asked = { areas: [{ area: "texts" as const }] }
    expect((await run(asked)).areas).toEqual([])
    current = true
    expect(ids(await run(asked))).toHaveLength(1)
    // Also when the owner chose others while it was read.
    const { run: during } = setUp(fakeModel(), {
      textsCurrent: () => !(current = !current),
    })
    expect((await during(asked)).areas).toEqual([])
  })

  it("gives nothing of an area the rules close, and keeps its place", async () => {
    letters({ id: "a" })
    const model = fakeModel()
    const { run } = setUp(model, { opensArea: (area) => area !== "email" })
    expect(page(await run({ areas: [{ area: "email", after: 0 }] }))).toEqual({
      area: "email",
      upTo: 0,
      more: false,
      items: [],
    })
    // One that never had a place starts with the last days once it opens.
    expect(page(await run({}))).toMatchObject({
      upTo: 0,
      window: { upTo: 1 },
      items: [],
    })
    expect(model.requests).toEqual([])
  })

  it("answers in time with what the model did not get to as unjudged, and goes on past it", async () => {
    letters({ id: "a" }, { id: "b" })
    const stuck = fakeModel({
      before: (_, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(new Error("given up"))
          )
        }),
    })
    const { run } = setUp(stuck, { deadlineMs: 30 })
    const answer = await run({})
    expect(page(answer).items.map(({ fact }) => fact?.matches)).toEqual([
      { topics: [], unjudged: ["boats"] },
      { topics: [], unjudged: ["boats"] },
    ])
    expect(awaitedItems(db).map(({ key }) => key)).toEqual([sha("a"), sha("b")])
  }, 10_000)

  it("leaves the rest for the next job when time is up, and gets on with every one", async () => {
    const stored = letters(
      ...Array.from({ length: 5 }, (_, i) => ({ id: `m${String(i)}` }))
    )
    drive("plan", "v1")
    const reader = createUnitReader(db, () => new Set(), nothingUnasked)
    const { run } = setUp(undefined, {
      deadlineMs: 1,
      lateMs: 0,
      reader: {
        ...reader,
        read: (ref) => {
          // As slow as the whole time there is.
          for (const until = performance.now() + 5; performance.now() < until;);
          return reader.read(ref)
        },
      },
    })
    const seen: string[] = []
    let areas: ChangesJob["areas"] = [{ area: "email" }, { area: "docs" }]
    let jobs = 0
    for (let more = true; more && jobs < 20; jobs++) {
      const answer = await run({ areas })
      seen.push(...ids(answer, 0), ...ids(answer, 1))
      more = answer.areas.some((one) => one.more)
      areas = next(answer)
    }
    expect(seen).toEqual([...stored, sha("v1")])
    expect(jobs).toBeGreaterThan(1)
  }, 10_000)

  it("passes over a to-do that is stored in another shape until Things is read again", async () => {
    db.exec(
      `INSERT INTO things_todo_now (todo_id, item_json) VALUES ('t1', '{"id":"t1"}')`
    )
    const { run } = setUp()
    const first = await run({ areas: [{ area: "todos" }] })
    expect(page(first)).toMatchObject({ upTo: 1, items: [] })
    putTodo(todo("t1"))
    expect(ids(await run({ areas: next(first) }))).toEqual(["t1"])
  })

  it("stops with core", async () => {
    letters({ id: "a" })
    const stop = new AbortController()
    stop.abort()
    await expect(setUp().run({}, stop.signal)).rejects.toThrow()
  })
})

describe("an item that was not ready", () => {
  const settled = async (model: FakeModel): Promise<void> => {
    for (let quiet = 0, calls = -1; quiet < 30;) {
      await new Promise((resolve) => setImmediate(resolve))
      quiet = calls === model.requests.length ? quiet + 1 : 0
      calls = model.requests.length
    }
  }
  /** The jobs beside the work that core does ahead of time, as in the data plane. */
  function together(model: FakeModel, clock = { now: NOW }, by = rules) {
    const away = { model: true }
    const reader = createUnitReader(db, () => new Set(), nothingUnasked)
    const get = () =>
      away.model
        ? Promise.reject(new Error("away"))
        : Promise.resolve<FakeModel>(model)
    const ahead = createAhead({
      db,
      reader,
      model: get,
      log: () => undefined,
      now: () => clock.now,
    })
    open.push(ahead)
    ahead.learn({ layers: [by] })
    const jobs = setUp(model, {
      model: get,
      opensArea: ahead.opensArea,
      wanted: ahead.want,
    })
    return { ...jobs, ahead, away }
  }

  it("comes again once it is judged, and only once", async () => {
    const [a] = letters({ id: "a" })
    const model = fakeModel({
      topic: (text) => (text.includes("Boats") ? 0.9 : 0.01),
    })
    const { run, ahead, away } = together(model)
    const first = await run({})
    expect(page(first).items[0]?.fact?.matches.unjudged).toEqual(["boats"])
    expect(ids(await run({ areas: next(first) }))).toEqual([])

    away.model = false
    ahead.schedule()
    await settled(model)
    const second = await run({ areas: next(first) })
    expect(page(second).items).toMatchObject([
      { id: a, fact: { matches: { topics: [{ sure: 90 }], unjudged: [] } } },
    ])
    ahead.schedule()
    await settled(model)
    expect(ids(await run({ areas: next(second) }))).toEqual([])
  })

  it("invariant: is no news when it comes again and was none before, and stays news to one it was that to", async () => {
    letters({ id: "a", date: "2029-12-20T08:00:00.000Z" })
    const model = fakeModel()
    const at = { now: NOW }
    const { run, ahead, away, clock } = together(model, at)
    const start = await run({})
    letters({ id: "b", date: "2029-12-20T08:00:00.000Z" })
    const marks = (answer: GateAssistantChanges) =>
      page(answer).items.map(({ id, backlog }) => [id, backlog])
    const first = await run({})
    expect(marks(first)).toEqual([
      [sha("a"), true],
      [sha("b"), true],
    ])
    // To this one b is news, as it had asked before.
    expect(marks(await run({ areas: next(start) }))).toEqual([
      [sha("b"), undefined],
    ])
    away.model = false
    // By now neither is from the last days, and a caller that has them is told all the same.
    at.now += 40 * 24 * 60 * MINUTE
    clock.now = at.now
    ahead.schedule()
    await settled(model)
    expect(marks(await run({ areas: next(first) }))).toEqual([
      [sha("a"), true],
      [sha("b"), true],
    ])
    expect(marks(await run({ areas: next(start) }))).toEqual([
      [sha("a"), true],
      [sha("b"), undefined],
    ])
  })

  it("invariant: is news once it changed, also when it was not ready before", async () => {
    await syncTexts(db, entityId, [
      text("g1", "2030-01-09T09:00:00Z", "Are you there?"),
    ])
    const model = fakeModel()
    const { run, ahead, away } = together(model)
    const areas: ChangesJob["areas"] = [{ area: "texts" }]
    const first = await run({ areas })
    expect(page(first).items).toMatchObject([{ backlog: true }])
    await syncTexts(db, entityId, [
      text("g1", "2030-01-09T09:00:00Z", "Are you there?"),
      text("g2", "2030-01-09T10:00:00Z", "The boat is here."),
    ])
    away.model = false
    ahead.schedule()
    await settled(model)
    const second = await run({ areas: next(first) })
    expect(ids(second)).toEqual(ids(first))
    expect(page(second).items[0]).not.toHaveProperty("backlog")
  })

  it("comes again after core starts anew before it was ready", async () => {
    const [a] = letters({ id: "a" })
    const model = fakeModel()
    const before = together(model)
    const first = await before.run({})
    await before.ahead.stop()

    const { run, away, ahead } = together(model)
    away.model = false
    ahead.schedule()
    await settled(model)
    expect(ids(await run({ areas: next(first) }))).toEqual([a])
  })

  it("comes again when its summary is written, not when the model gave none", async () => {
    const [a = ""] = letters({ id: "a" })
    const clock = { now: NOW }
    const written: { words?: string } = {}
    const model = fakeModel({
      reply: (request) =>
        request.kind === "digest.summarize" && written.words === undefined
          ? "no summary"
          : undefined,
      summary: () => written.words ?? "",
    })
    const { run, texts, ahead, away } = together(model, clock)
    away.model = false
    ahead.schedule()
    const first = await run({})
    expect(page(first).items[0]?.fact?.matches.unjudged).toEqual([])
    const wants = {
      kind: "look_texts" as const,
      items: [
        // Something the rules do not prepare: only this caller asked for it.
        {
          id: a,
          part: "summary" as const,
          cap: 80,
          hide: ["amounts" as const],
        },
      ],
    }
    expect((await texts(wants, never)).items).toMatchObject([
      { id: a, later: true },
    ])
    ahead.schedule()
    await settled(model)
    expect(ids(await run({ areas: next(first) }))).toEqual([])

    written.words = "A survey is booked."
    clock.now += 60 * MINUTE
    ahead.schedule()
    await settled(model)
    const second = await run({ areas: next(first) })
    expect(ids(second)).toEqual([a])
    expect((await texts(wants, never)).items).toMatchObject([
      { id: a, summary: written.words },
    ])
    ahead.schedule()
    await settled(model)
    expect(ids(await run({ areas: next(second) }))).toEqual([])
  })

  it("does not come again for a look, whose caller asks again itself", async () => {
    letters({ id: "a" })
    const model = fakeModel()
    const { run, look, ahead, away } = together(model)
    const start = { areas: next(await run({ days: 1 })) }
    await look(
      { kind: "look", area: "email", days: 30, limit: 5, ...asker },
      never
    )
    expect(awaitedItems(db)).toEqual([])
    away.model = false
    ahead.schedule()
    await settled(model)
    expect(ids(await run(start))).toEqual([])
  })

  it("is forgotten when it went away meanwhile", async () => {
    drive("plan", "v1")
    const model = fakeModel()
    const hides = layer([line("area:docs", 45, ["sensitive"])])
    const { run: any, ahead, away } = together(model, undefined, hides)
    const run = (job: Partial<ChangesJob>) => any({ ...job, layers: [hides] })
    const first = await run({ areas: [{ area: "docs" }] })
    expect(awaitedItems(db)).toHaveLength(1)
    drive("plan", null)
    const gone = await run({ areas: next(first) })
    expect(page(gone).items).toMatchObject([{ id: sha("v1"), gone: true }])
    away.model = false
    ahead.schedule()
    await settled(model)
    expect(awaitedItems(db)).toEqual([])
    expect(ids(await run({ areas: next(gone) }))).toEqual([])
  })
})

describe("a source that is read for the first time", () => {
  it("brings only the last days of what it held, before and after its first read ends", async () => {
    const { run } = setUp(undefined, { sources: every })
    const start = await run({})
    await syncBegan(db, "gmail")
    letters(
      { id: "old", date: "2029-11-20T08:00:00.000Z" },
      { id: "new", date: "2030-01-05T08:00:00.000Z" }
    )
    const during = await run({ areas: next(start) })
    expect(ids(during)).toEqual([sha("new")])
    letters(
      { id: "older", date: "2029-10-20T08:00:00.000Z" },
      { id: "newer", date: "2030-01-06T08:00:00.000Z" }
    )
    await syncEnded(db, "gmail")
    // An old mail after that is one that somebody just sent on or moved in.
    letters({ id: "moved", date: "2029-10-01T08:00:00.000Z" })
    const after = await run({ areas: next(during) })
    expect(ids(after)).toEqual([sha("newer"), sha("moved")])
    expect(page(after).items.map(({ backlog }) => backlog)).toEqual([
      true,
      undefined,
    ])
    // A later read that starts over is after an outage: all it brings is news.
    await syncBehind(db, "gmail")
    letters({ id: "missed", date: "2029-11-21T08:00:00.000Z" })
    expect(ids(await run({ areas: next(after) }))).toEqual([sha("missed")])
  })

  it("brings only the last days of a conversation the owner opened later, and every text after that", async () => {
    const { run } = setUp(undefined, { sources: every })
    const asked = async (from?: GateAssistantChanges) =>
      run({ areas: from === undefined ? [{ area: "texts" }] : next(from) })
    const tobins = (guid: string, day: string) =>
      text(guid, `${day}T09:00:00Z`, "Hello", {
        chat: TOBIN_CHAT,
        sender: TOBIN,
      })
    await syncTexts(db, entityId, [], [MIRA_CHAT])
    await syncEnded(db, "messages")
    const start = await asked()
    await syncTexts(db, entityId, [
      tobins("g1", "2029-10-01"),
      tobins("g2", "2030-01-05"),
    ])
    const opened = await asked(start)
    expect(page(opened).items.map(({ backlog }) => backlog)).toEqual([true])
    namePeople(db, [chatWith(TOBIN_CHAT, { [TOBIN]: null })])
    const named = await asked(opened)
    expect(ids(named)).toEqual(ids(opened))
    // What comes once it was read from its start is news, whatever its date.
    db.exec("UPDATE message_chats SET history = 'done'")
    await syncTexts(db, entityId, [tobins("g3", "2029-10-01")])
    const later = await asked(named)
    expect(page(later).items.map(({ backlog }) => backlog)).toEqual([undefined])
  })

  it("holds back nothing of a mailbox while another one is read for the first time", async () => {
    const { run } = setUp(undefined, {
      sources: () => new Map([...every(), ["proton-mail", 60_000]]),
    })
    await syncEnded(db, "gmail")
    const start = await run({})
    await syncBegan(db, "proton-mail")
    const old = "2029-11-20T08:00:00.000Z"
    letters({ id: "moved", date: old }, { id: "came" })
    addDocs(
      db,
      ["held", "holds"].map((id) => ({
        ...mail({
          id,
          body: "A note.",
          date: id === "held" ? old : "2030-01-05T08:00:00.000Z",
        }),
        source: "proton",
        entityId,
      }))
    )
    const { items } = page(await run({ areas: next(start) }))
    expect(items.map(({ id, backlog }) => [id, backlog])).toEqual([
      [sha("moved"), undefined],
      [sha("came"), undefined],
      [sha("holds"), true],
    ])
  })

  it("brings only the last days of what reading the whole inbox adds to Gmail later", async () => {
    const gmail = createFakeGmail()
    const client = createGmailClient(gmail.transport)
    const entities = createProfileStore(db, { audit: () => Promise.resolve() })
    await entities.setDefaultEntityId(entityId)
    const account = { accountRef: "owner@example.net", entities }
    const add = (id: string, date: string) =>
      gmail.add({
        id,
        threadId: id,
        labelIds: ["INBOX"],
        raw: rfc822({
          messageId: `${id}@example.org`,
          subject: `Note ${id}`,
          body: `The survey of boat ${id} is booked.`,
          date,
        }),
      })
    const refs = (answer: GateAssistantChanges) =>
      page(answer).items.map(({ id, backlog }) => [
        db
          .prepare("SELECT source_ref FROM documents WHERE sha256 = ?")
          .get(id)?.["source_ref"],
        backlog,
      ])
    add("first", "Mon, 07 Jan 2030 09:00:00 +0000")
    await syncBegan(db, "gmail")
    await indexGmailMessages(db, client, ["first"], account)
    await syncEnded(db, "gmail")
    const { run } = setUp()
    const before = await run({})

    add("years-old", "Mon, 07 Jan 2019 09:00:00 +0000")
    add("days-old", "Tue, 08 Jan 2030 09:00:00 +0000")
    await indexGmailMessages(db, client, ["years-old", "days-old"], account)
    const after = await run({ areas: next(before) })
    expect(refs(after)).toEqual([["days-old", true]])
    // What the sync brings after that is news again.
    letters({ id: "new" })
    const last = await run({ areas: next(after) })
    expect(page(last).items.map(({ backlog }) => backlog)).toEqual([undefined])
  })

  it("reaches past the start of a read that is still paging", async () => {
    letters({ id: "n1" }, { id: "n2" })
    const { run } = setUp(undefined, { sources: every })
    const first = await run({ limit: 1 })
    expect(page(first).window?.upTo).toBe(2)
    await syncBegan(db, "gmail")
    letters({ id: "old", date: "2029-11-20T08:00:00.000Z" }, { id: "n3" })
    await syncEnded(db, "gmail")
    const second = await run({ areas: next(first) })
    expect(ids(second)).toEqual([sha("n2"), sha("n3")])
  })

  it("holds that back for good, also once core does not read the source any more", async () => {
    const { run } = setUp()
    const start = await run({})
    await syncBegan(db, "gmail")
    letters({ id: "old", date: "2029-11-20T08:00:00.000Z" })
    await syncEnded(db, "gmail")
    await syncOff(db, "gmail")
    letters({ id: "moved", date: "2029-11-20T08:00:00.000Z" })
    expect(ids(await run({ areas: next(start) }))).toEqual([sha("moved")])
  })
})

describe("sources", () => {
  const state = (answer: {
    sources: { connector: string; syncing: boolean }[]
  }) =>
    Object.fromEntries(
      answer.sources.map(({ connector, syncing }) => [connector, syncing])
    )

  it("says how far each one was read, and names none that is off, not set up or never tried", async () => {
    const { sources, clock } = setUp(undefined, { sources: every })
    expect(sources()).toEqual({ sources: [] })
    const at = new Date(clock.now + 1).toISOString()
    await syncEnded(db, "gmail", { syncedAt: at })
    await syncEnded(db, "apple-eventkit", { syncedAt: at, caughtUp: false })
    await syncBegan(db, "messages")
    await syncEnded(db, "drive", { syncedAt: at })
    const answer = sources()
    expect(validateGateAssistantSources(answer).ok).toBe(true)
    expect(answer.sources).toEqual([
      {
        connector: "apple-eventkit",
        areas: ["calendar"],
        syncing: true,
        lastSyncedAt: at,
      },
      {
        connector: "gmail",
        areas: ["email"],
        syncing: false,
        lastSyncedAt: at,
      },
      { connector: "messages", areas: ["texts"], syncing: true },
    ])
    await syncOff(db, "messages")
    expect(state(sources())).toEqual({ "apple-eventkit": true, gmail: false })
  })

  it("does not call one caught up that core has not read since it started, or that stopped being read", async () => {
    const before = new Date(NOW - MINUTE).toISOString()
    await syncEnded(db, "gmail", { syncedAt: before })
    // Read a few times a day: its last read counts until the next is due.
    await syncEnded(db, "simplefin", { syncedAt: before })
    const { sources, clock } = setUp(undefined, { sources: every })
    expect(state(sources())).toEqual({ gmail: true, simplefin: false })
    await syncEnded(db, "gmail", { syncedAt: new Date(NOW).toISOString() })
    expect(state(sources())).toEqual({ gmail: false, simplefin: false })
    clock.now += 11 * MINUTE
    expect(state(sources())).toEqual({ gmail: true, simplefin: false })
    clock.now += 12 * 60 * MINUTE
    expect(state(sources())).toEqual({ gmail: true, simplefin: true })
  })

  it("comes with every answer, as it was before the changes were read", async () => {
    await syncBegan(db, "gmail")
    letters({ id: "a" })
    const model = fakeModel({
      // The first read ends while the answer is being made.
      before: () => syncEnded(db, "gmail"),
    })
    const { run } = setUp(model, { sources: every })
    const answer = await run({})
    expect(model.requests).not.toEqual([])
    expect(answer.sources).toEqual([
      { connector: "gmail", areas: ["email"], syncing: true },
    ])
  })
})
