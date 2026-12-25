import type { DatabaseSync } from "node:sqlite"
import { maskText, maskedText } from "@eido/schemas"
import { beforeEach, describe, expect, it } from "vitest"
import {
  GROUP_CHAT,
  MIRA,
  MIRA_CHAT,
  TOBIN,
  own as ownText,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import {
  attachment,
  indexEvents,
  indexTodos,
  ingest,
  mail,
  sha,
} from "../context/context.test-support"
import { ingestBatch } from "../index/ingest"
import type { IndexedDocument } from "../index/ingest"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { createMemoryStore } from "../memory/store"
import { cachedText, nothingUnasked } from "./access.test-support"
import { writeSummary } from "./cache"
import { createUnitReader } from "./units"
import type { UnitReader } from "./units"

const OWNER = "bram.oster@example.invalid"
const SINCE = new Date("2030-01-01T00:00:00.000Z")
let db: DatabaseSync
let entityId: string
let reader: UnitReader

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  reader = createUnitReader(db, () => new Set([OWNER]), nothingUnasked)
})

const store = (...documents: IndexedDocument[]): string[] =>
  addDocs(
    db,
    documents.map((document) => ({ ...document, entityId }))
  )

const letter = (id: string, over: Partial<IndexedDocument> = {}) => ({
  ...mail({
    id,
    date: "2030-01-05T08:00:00.000Z",
    subject: "Plot inspection",
    body: "The inspection is on Tuesday.",
    from: "Ada Quill",
  }),
  names: [{ role: "from" as const, name: "Ada Quill" }],
  ...over,
})

/** A file as Drive stores it: a version per edit, and a head naming the current one. */
function storeFile(id: string, body: string, title = "Lease.pdf"): string {
  const sha256 = sha(`${id}:${body}`)
  ingestBatch(db, {
    connector: "drive",
    stream: "files",
    documents: [
      {
        sha256,
        source: "drive",
        sourceRef: id,
        mime: "application/pdf",
        entityId,
        title,
        body,
      },
    ],
    heads: [{ source: "drive", sourceRef: id, sha256 }],
    nextCursor: body,
  })
  return sha256
}

function storeTransaction(id: string, cents: number, description: string) {
  db.prepare(
    "INSERT OR IGNORE INTO accounts (id, connector, name, currency, entity_id) VALUES ('acc', 'simplefin', 'Checking', 'USD', ?)"
  ).run(entityId)
  db.prepare(
    `INSERT INTO transactions (id, account_id, entity_id, posted_at, amount_cents, currency, description, raw_json, ingested_at)
     VALUES (?, 'acc', ?, '2030-01-04T00:00:00.000Z', ?, 'USD', ?, '{}', '2030-01-04T00:00:00.000Z')`
  ).run(id, entityId, cents, description)
}

describe("a mail", () => {
  it("names everyone on it but the owner, and who it is from", () => {
    const [id = ""] = store(
      letter("m1", {
        addresses: [
          { role: "from", address: "Ada <Ada.Quill@Example.invalid>" },
          { role: "reply_to", address: "desk@example.org" },
          { role: "to", address: OWNER },
          { role: "cc", address: "cleo.varn@example.net" },
          { role: "bcc", address: "dov@example.com" },
        ],
      })
    )
    const unit = reader.ofDocument(id)
    expect(unit).toMatchObject({
      area: "email",
      id,
      who: "Ada Quill",
      about: "Plot inspection",
      when: "2030-01-05T08:00:00.000Z",
      text: "The inspection is on Tuesday.",
      length: 29,
      material: "mail",
    })
    expect(unit?.addresses).toEqual(["ada.quill@example.invalid"])
    expect([...(unit?.others ?? [])].sort()).toEqual([
      "cleo.varn@example.net",
      "desk@example.org",
      "dov@example.com",
    ])
    // Names a hidden-people line has to find in the text, the ones addresses give away included.
    expect(unit?.names).toEqual(
      expect.arrayContaining(["Ada Quill", "cleo", "varn", "dov"])
    )
  })

  it("names who the owner wrote to when the owner sent it", () => {
    const [id = ""] = store(
      letter("m2", {
        addresses: [
          { role: "from", address: OWNER },
          { role: "to", address: "cleo.varn@example.net" },
        ],
        names: [],
      })
    )
    expect(reader.ofDocument(id)?.who).toBe("cleo.varn@example.net")
  })

  it("invariant: a mail with more people than the gate can be told of is left out", () => {
    const crowd = (count: number): IndexedDocument["addresses"] =>
      Array.from({ length: count }, (_, i) => ({
        role: "cc" as const,
        address: `info${String(i)}@example.org`,
      }))
    const [sixty = "", more = ""] = store(
      letter("m3", { addresses: crowd(60) }),
      letter("m4", { addresses: crowd(61) })
    )
    expect(reader.ofDocument(sixty)?.others).toHaveLength(60)
    expect(reader.ofDocument(more)).toBeUndefined()
  })

  it("invariant: is left out when its senders' names hold more words than can be hidden in time", () => {
    const words = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => `Name${String(from + i)}`).join(
        " "
      )
    const named = (id: string, people: number, each: number) =>
      letter(id, {
        names: Array.from({ length: people }, (_, i) => ({
          role: "cc" as const,
          name: words(i * each, each),
        })),
      })
    const [few = "", many = ""] = store(named("n1", 40, 4), named("n2", 40, 20))
    expect(reader.ofDocument(few)?.names.length).toBeGreaterThan(39)
    expect(reader.ofDocument(many)).toBeUndefined()
  })

  it("invariant: no password or sign-in code is in what is read of it", () => {
    const [id = ""] = store(
      letter("m5", {
        title: "Password: Maple7Lantern",
        body: "Your sign-in code is 482913.",
      })
    )
    const unit = JSON.stringify(reader.ofDocument(id))
    expect(unit).not.toContain("Maple7Lantern")
    expect(unit).not.toContain("482913")
  })

  it.each([
    ["Re: velvetharbor for the cabin", "The wifi password is velvetharbor."],
    ["Re: velvetharbor", "The password is velvetharbor for the cabin."],
    ["Wifi password: velvetharbor", "Use velvetharbor for the guests."],
    ["Wifi password cabin", "velvetharbor"],
  ])(
    "invariant: nor one that only its other half calls a password: %j over %j",
    (title, body) => {
      const [id = ""] = store(letter("m5", { title, body }))
      expect(JSON.stringify(reader.ofDocument(id))).not.toContain(
        "velvetharbor"
      )
      expect(
        reader.list({
          area: "email",
          since: SINCE,
          limit: 5,
          about: "velvetharbor",
        }).units
      ).toEqual([])
    }
  )

  it("gives an attachment the people of its mail, and none without the mail", () => {
    const [, file = "", stray = ""] = store(
      letter("m6"),
      attachment("plan", "m6", "The shed roof plan."),
      attachment("stray", "gone", "Another plan.")
    )
    expect(reader.ofDocument(file)).toMatchObject({
      area: "email",
      addresses: ["ada.quill@example.invalid"],
      material: "attachment",
      within: { id: sha("m6"), about: "Plot inspection", material: "mail" },
    })
    expect(reader.ofDocument(stray)).toBeUndefined()
  })
})

describe("a file", () => {
  it("keeps its id and changes its version when it is edited", () => {
    const first = storeFile("f1", "The rent is due.")
    const second = storeFile("f1", "The rent is paid.")
    expect(reader.ofDocument(first)).toBeUndefined()
    expect(reader.ofDocument(second)).toMatchObject({
      area: "docs",
      id: first,
      version: second,
      about: "Lease.pdf",
      addresses: [],
    })
  })

  it("says how long a very long one is and reads only its start", () => {
    const id = storeFile("f2", "word ".repeat(40_000))
    const unit = reader.ofDocument(id)
    expect(unit?.cut).toBe(true)
    expect(unit?.length).toBe(200_000)
    expect(unit?.text.length).toBeLessThanOrEqual(120_000)
  })
})

describe("a conversation", () => {
  it("is one item a day, with everyone who ever wrote in the group", async () => {
    await syncTexts(db, entityId, [
      text("g1", "2030-01-02T09:00:00.000Z", "Hello all", { chat: GROUP_CHAT }),
      text("g2", "2030-01-03T09:00:00.000Z", "Who brings cake?", {
        chat: GROUP_CHAT,
        sender: TOBIN,
      }),
      ownText("g3", "2030-01-03T10:00:00.000Z", "I will", { chat: GROUP_CHAT }),
    ])
    const { units } = reader.list({ area: "texts", since: SINCE, limit: 10 })
    expect(units.map((unit) => unit.text)).toEqual([
      `${TOBIN}: Who brings cake?\nOwner: I will`,
      `${MIRA}: Hello all`,
    ])
    expect(units[0]?.addresses).toEqual([])
    expect([...(units[0]?.others ?? [])].sort()).toEqual([MIRA, TOBIN])
    expect(units[0]?.when).toBe("2030-01-03T10:00:00.000Z")
  })

  it("names the other person of a direct one that only the owner wrote in", async () => {
    await syncTexts(db, entityId, [
      ownText("d1", "2030-01-02T09:00:00.000Z", "On my way"),
    ])
    const [unit] = reader.list({ area: "texts", since: SINCE, limit: 1 }).units
    expect(unit).toMatchObject({ addresses: [MIRA], who: MIRA })
  })

  it("keeps its id and changes its version when a text comes in or is unsent", async () => {
    const first = text("d1", "2030-01-02T09:00:00.000Z", "Lunch?")
    await syncTexts(db, entityId, [first])
    const read = () =>
      reader.read({ kind: "texts", chat: MIRA_CHAT, day: "2030-01-02" })
    const before = read()
    await syncTexts(db, entityId, [
      text("d2", "2030-01-02T09:05:00.000Z", "At noon"),
    ])
    const after = read()
    expect(after?.id).toBe(before?.id)
    expect(after?.version).not.toBe(before?.version)
    await syncTexts(db, entityId, [
      text("d2", "2030-01-02T09:05:00.000Z", { kind: "unsent" }),
    ])
    expect(read()?.version).toBe(before?.version)
  })
})

describe("a transaction", () => {
  it.each([
    ["Checking 4471", "Checking [hidden]"],
    ["VISA *4471", "VISA [hidden]"],
    ["Everyday ...4471", "Everyday [hidden]"],
    ["Savings (4471)", "Savings [hidden]"],
    ["Amex 44712290", "Amex [hidden]"],
    ["Debit xxxx-4471 joint", "Debit [hidden] joint"],
    ["Joint 360", "Joint 360"],
  ])("lets the number in the account name %s be hidden", (name, shown) => {
    storeTransaction("TRN-1", -100, "GREENHOUSE SUPPLY")
    db.prepare("UPDATE accounts SET name = ?").run(name)
    const [unit] = reader.list({ area: "money", since: SINCE, limit: 1 }).units
    const masked = maskedText(
      maskText(unit?.text ?? "", { hide: ["numbers"], terms: {} })
    )
    expect(masked).toBe(
      `Payment: 1.00 USD to GREENHOUSE SUPPLY. Account: ${shown}.`
    )
  })

  it("is one line, under an id that is not the bank's", () => {
    storeTransaction("TRN-1", -12050, "GREENHOUSE SUPPLY")
    const { units } = reader.list({ area: "money", since: SINCE, limit: 5 })
    expect(units).toHaveLength(1)
    expect(units[0]).toMatchObject({
      who: "GREENHOUSE SUPPLY",
      about: "Payment",
      text: "Payment: 120.50 USD to GREENHOUSE SUPPLY. Account: Checking.",
      addresses: [],
    })
    expect(JSON.stringify([units[0]?.id, units[0]?.version])).not.toContain(
      "TRN-1"
    )
  })
})

describe("to-dos and events", () => {
  it("go by the id their own app gave them, as the gate knows them", () => {
    const plain = createUnitReader(db, () => new Set(), nothingUnasked)
    const documents = [
      { spec: { id: "todo-1", title: "Call the greenhouse" }, area: "todos" },
    ]
    db.exec("DROP TRIGGER documents_entity_on_insert")
    indexTodos(
      db,
      documents.map(({ spec }) => spec)
    )
    indexEvents(db, [
      { uid: "event-1", title: "Repotting", start: "2030-01-04T09:00:00Z" },
    ])
    expect(plain.ofDocument(sha("todo:todo-1:open"))).toMatchObject({
      area: "todos",
      id: "todo-1",
    })
    expect(
      plain.ofDocument(sha("event:apple-eventkit:event-1:Repotting"))
    ).toMatchObject({ area: "calendar", id: "event-1" })
  })

  it("says that an event is nobody's only when it is known to have no guests", () => {
    const plain = createUnitReader(db, () => new Set(), nothingUnasked)
    const start = "2030-01-04T09:00:00Z"
    indexEvents(
      db,
      [
        { uid: "own", title: "Swim", start, hasAttendees: false },
        { uid: "met", title: "Meet", start, hasAttendees: true },
        { uid: "old", title: "Weed", start },
      ],
      entityId
    )
    const kinds = (uid: string, title: string) => {
      const unit = plain.ofDocument(sha(`event:apple-eventkit:${uid}:${title}`))
      if (unit === undefined) throw new Error("no event")
      return unit.senderKinds
    }
    expect(kinds("own", "Swim")).toEqual([])
    expect(kinds("met", "Meet")).toBeUndefined()
    expect(kinds("old", "Weed")).toBeUndefined()
  })
})

describe("list", () => {
  it("gives the newest mails, without attachments, and says there were more", () => {
    store(
      letter("a", { occurredAt: "2030-01-01T08:00:00.000Z" }),
      letter("b", { occurredAt: "2030-01-03T08:00:00.000Z" }),
      letter("c", { occurredAt: "2030-01-02T08:00:00.000Z" }),
      attachment("plan", "b", "The shed roof plan.")
    )
    const listed = reader.list({ area: "email", since: SINCE, limit: 2 })
    expect(listed.units.map((unit) => unit.id)).toEqual([sha("b"), sha("c")])
    expect(listed.more).toBe(true)
    expect(
      reader.list({
        area: "email",
        since: new Date("2030-01-02T12:00:00.000Z"),
        limit: 5,
      }).units
    ).toHaveLength(1)
  })

  it("finds what holds any of the words, newest first whatever it holds, and leaves out other areas", () => {
    store(
      letter("one", {
        title: "Hello",
        body: "The shed is blue.",
        occurredAt: "2030-01-03T08:00:00.000Z",
      }),
      letter("both", {
        title: "Roof",
        body: "The shed roof is mended.",
        occurredAt: "2030-01-02T08:00:00.000Z",
      }),
      letter("none", { title: "Hello", body: "Dinner on Sunday." })
    )
    storeFile("f1", "A shed roof report.")
    const { units } = reader.list({
      area: "email",
      since: SINCE,
      limit: 5,
      about: "find my latest emails about the shed roof",
    })
    expect(units.map((unit) => unit.id)).toEqual([sha("one"), sha("both")])
  })

  it("goes on where the page before it stopped", () => {
    store(
      ...["a", "b", "c", "d", "e"].map((id, i) =>
        letter(id, {
          body: `The shed, part ${id}.`,
          occurredAt: `2030-01-0${String(9 - i)}T08:00:00.000Z`,
        })
      )
    )
    for (const about of [undefined, "shed"]) {
      const page = (skip: number) => {
        const { units, more } = reader.list({
          area: "email",
          since: SINCE,
          limit: 2,
          skip,
          ...(about === undefined ? {} : { about }),
        })
        return { ids: units.map((unit) => unit.id), more }
      }
      expect(page(0)).toEqual({ ids: [sha("a"), sha("b")], more: true })
      expect(page(2)).toEqual({ ids: [sha("c"), sha("d")], more: true })
      expect(page(4)).toEqual({ ids: [sha("e")], more: false })
    }
  })

  it("invariant: whether an item is found never depends on what another item holds", () => {
    store(
      letter("open", {
        names: [{ role: "from", name: "Catherine Vale" }],
        body: "The roof is done.",
      })
    )
    const found = (about: string) =>
      reader
        .list({ area: "email", since: SINCE, limit: 5, about })
        .units.map((unit) => unit.id)
    const guesses = ["cathryn", "roofs", "vail", "dahlia"]
    const before = guesses.map((about) => found(about).includes(sha("open")))
    expect(before).toEqual([true, true, true, false])
    // Another item now holds each of the words as the reader spells it.
    store(
      letter("closed", {
        names: [{ role: "from", name: "Cathryn Vail" }],
        body: "Dahlias, a dahlia and the roofs.",
      })
    )
    expect(guesses.map((about) => found(about).includes(sha("open")))).toEqual(
      before
    )
  })

  it("treats a request of only filler words as no request", () => {
    store(letter("a"))
    expect(
      reader.list({
        area: "email",
        since: SINCE,
        limit: 5,
        about: "show me the latest emails",
      }).units
    ).toHaveLength(1)
  })

  it("finds transactions by what the bank wrote", () => {
    storeTransaction("TRN-1", -12050, "GREENHOUSE SUPPLY")
    storeTransaction("TRN-2", 990, "BAKERY")
    const { units } = reader.list({
      area: "money",
      since: SINCE,
      limit: 5,
      about: "bakery",
    })
    expect(units.map((unit) => unit.text)).toEqual([
      "Money in: 9.90 USD from BAKERY. Account: Checking.",
    ])
  })

  it("invariant: a guess at a password does not find the mail that holds it", () => {
    store(letter("a", { body: "The door code is Maple7Lantern, see you." }))
    const found = (about: string) =>
      reader.list({ area: "email", since: SINCE, limit: 5, about }).units.length
    expect(found("maple7lantern")).toBe(0)
    expect(found("door")).toBe(1)
  })

  it("invariant: what an agent asks for is only ever matched, never run", () => {
    ingest(db, [])
    store(letter("a"))
    for (const about of [
      '" OR 1=1 --',
      "NEAR(a b) AND *",
      "'); DROP TABLE documents",
    ])
      expect(
        reader.list({ area: "email", since: SINCE, limit: 5, about }).units
          .length
      ).toBeLessThanOrEqual(1)
    expect(
      reader.list({ area: "email", since: SINCE, limit: 5 }).units
    ).toHaveLength(1)
  })
})

describe("a memory", () => {
  const list = (over: Partial<Parameters<UnitReader["list"]>[0]> = {}) =>
    reader.list({ area: "memories", since: SINCE, limit: 10, ...over })

  it("is the owner's words from nobody, however old, newest first", async () => {
    const memories = createMemoryStore({
      db,
      now: () => new Date("2020-01-01T00:00:00.000Z"),
    })
    await memories.save("My sister Dana Whitlock is vegan", { origin: "list" })
    await memories.save("I prefer short answers", { origin: "chat" })
    const [first, second] = list().units
    expect(first).toMatchObject({
      area: "memories",
      text: "I prefer short answers",
      when: "2020-01-01T00:00:00.000Z",
      addresses: [],
      others: [],
      senderKinds: [],
      sources: [],
    })
    // It has no subject and no sender to give away.
    expect(first).not.toHaveProperty("about")
    expect(first).not.toHaveProperty("who")
    expect(second?.text).toContain("Dana")
    expect(list({ about: "vegan" }).units.map(({ id }) => id)).toEqual([
      second?.id,
    ])
    expect(list({ limit: 1 })).toMatchObject({ more: true })
  })

  it("changes its version with its words, and is gone when deleted", async () => {
    const memories = createMemoryStore({ db })
    const saved = await memories.save("I like tea", { origin: "list" })
    const id = saved.ok ? saved.memory.id : ""
    const before = reader.read({ kind: "memory", memory: id })
    await memories.change(id, "I like coffee")
    const after = reader.read({ kind: "memory", memory: id })
    expect(after?.id).toBe(before?.id)
    expect(after?.version).not.toBe(before?.version)
    await memories.remove(id)
    expect(reader.read({ kind: "memory", memory: id })).toBeUndefined()
    expect(list().units).toEqual([])
  })

  it.each(["changed", "deleted"])(
    "leaves nothing behind that the model writes of it after it was %s",
    async (how) => {
      const memories = createMemoryStore({ db })
      const saved = await memories.save("I like tea", { origin: "list" })
      const id = saved.ok ? saved.memory.id : ""
      const [unit] = list().units
      if (unit === undefined) throw new Error("no memory")
      const hidden = { hide: [], terms: {} }
      const write = () => writeSummary(db, unit, 80, "Tea.", hidden, "m")
      expect(await write()).toBe(true)
      expect(cachedText(db)).toContain("Tea.")
      await (how === "changed"
        ? memories.change(id, "I like coffee")
        : memories.remove(id))
      expect(cachedText(db)).not.toContain("Tea.")
      expect(await write()).toBe(false)
      expect(cachedText(db)).not.toContain("Tea.")
    }
  )
})
