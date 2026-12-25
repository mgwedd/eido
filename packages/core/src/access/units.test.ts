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
import { UNREAD_MIME } from "../connectors/mail/parse"
import { ingestBatch } from "../index/ingest"
import type { IndexedDocument } from "../index/ingest"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { createMemoryStore } from "../memory/store"
import { cachedText, itemsAt, nothingUnasked } from "./access.test-support"
import { writeSummary } from "./cache"
import { createUnitReader } from "./units"
import type { UnitQuery, UnitReader } from "./units"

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
  it("that is known only by its headers is taken for one not read whole", () => {
    const [read = "", unread = ""] = store(
      letter("m1", {}),
      letter("m2", { mime: UNREAD_MIME })
    )
    expect(reader.ofDocument(read)).toMatchObject({ cut: false })
    expect(reader.ofDocument(unread)).toMatchObject({
      cut: true,
      who: "Ada Quill",
      material: "mail",
    })
  })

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
    }
  )

  const inThread = (id: string, threadId: string, body: string) => ({
    ...letter(id, { title: "Note", body }),
    headers: { references: [], threadId },
  })
  const file = (id: string, mail: string, title: string, body: string) => ({
    ...attachment(id, mail, body),
    title,
  })

  it.each([
    [
      "its mail opens it",
      [
        letter("m1", { body: "The password is velvetharbor." }),
        file("f1", "m1", "Statement.pdf", "Type velvetharbor to open it."),
      ],
    ],
    [
      "it opens its mail",
      [
        file("f1", "m1", "Wifi.pdf", "The password is velvetharbor."),
        letter("m1", { body: "Is velvetharbor still right?" }),
      ],
    ],
    [
      "another file of the mail opens it",
      [
        letter("m1", { body: "Two files, one is velvetharbor.pdf." }),
        file("f1", "m1", "a.pdf", "The password is velvetharbor."),
        file("f2", "m1", "velvetharbor.pdf", "Use Velvetharbor."),
      ],
    ],
    [
      "an answer in the thread gives it away",
      [
        inThread("m1", "t1", "Is it velvetharbor?"),
        inThread("m2", "t1", "Yes, the password is velvetharbor."),
        file("f1", "m1", "a.pdf", "velvetharbor"),
      ],
    ],
  ])(
    "invariant: a password is hidden in all of a thread when %s",
    (_, documents) => {
      const units = store(...documents).map((id) => reader.ofDocument(id))
      expect(units).toHaveLength(documents.length)
      for (const unit of units) {
        expect(`${unit?.about ?? ""} ${unit?.text ?? ""}`).toContain("[hidden]")
        expect(JSON.stringify(unit)).not.toMatch(/velvetharbor/i)
      }
    }
  )

  it("invariant: gives nothing of a text past what is read of it", () => {
    const [id = ""] = store(
      letter("m1", {
        body: `${"The shed is dry. ".repeat(8_000)}Bring dahlias.`,
      })
    )
    const unit = reader.ofDocument(id)
    expect(unit?.cut).toBe(true)
    expect(unit?.text.length).toBeLessThanOrEqual(120_000)
    expect(unit?.text).not.toContain("dahlias")
  })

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
    const units = await itemsAt(reader, { area: "texts", since: SINCE })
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
    const [unit] = await itemsAt(reader, { area: "texts", since: SINCE })
    expect(unit).toMatchObject({ addresses: [MIRA], who: MIRA })
  })

  it("invariant: gives no password that only a text across midnight says is one", async () => {
    await syncTexts(db, entityId, [
      ownText("n1", "2030-01-02T23:59:00.000Z", "What's the gate code?"),
      text("n2", "2030-01-03T00:01:00.000Z", "4829 and mind the step"),
      text("n3", "2030-01-04T09:00:00.000Z", "Is it still 4829?"),
      text("n4", "2030-01-06T09:00:00.000Z", "Bus 4829 is late"),
      text("n5", "2030-01-03T08:00:00.000Z", "4829 bulbs came", {
        chat: GROUP_CHAT,
      }),
    ])
    const units = await itemsAt(reader, { area: "texts", since: SINCE })
    expect(units.map((unit) => unit.text)).toEqual([
      `${MIRA}: Bus 4829 is late`,
      // The question was two days before.
      `${MIRA}: Is it still 4829?`,
      `${MIRA}: 4829 bulbs came`,
      `${MIRA}: [hidden] and mind the step`,
      "Owner: What's the gate code?",
    ])
    const night = units[3]
    if (night === undefined) throw new Error("expected the night")
    expect(reader.passwordsOf(night)).toEqual(["4829"])
    // One that comes in later, just before midnight, counts for the day after it from then on.
    const [day] = units
    if (day === undefined) throw new Error("expected the day")
    expect(reader.passwordsOf(day)).toEqual([])
    await syncTexts(db, entityId, [
      ownText("n6", "2030-01-05T23:59:00.000Z", "The door code is 4829"),
    ])
    expect(reader.read(day.ref)?.text).toBe(`${MIRA}: Bus [hidden] is late`)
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

it("names whoever an item is from whole, or by address, never by half a name", async () => {
  const [mail = ""] = store(
    letter("m1", {
      addresses: [
        { role: "from", address: "desk@example.org" },
        { role: "to", address: OWNER },
      ],
      names: [{ role: "from", name: `${"Yard ".repeat(60)}555 010 7788` }],
    })
  )
  expect(reader.ofDocument(mail)?.who).toBe("desk@example.org")

  const people = Array.from(
    { length: 40 },
    (_, i) => `+15555550${String(100 + i)}`
  )
  await syncTexts(
    db,
    entityId,
    people.map((sender, i) =>
      text(`g${String(i)}`, "2030-01-05T09:00:00.000Z", "Hello", {
        sender,
        chat: GROUP_CHAT,
      })
    )
  )
  const [day] = await itemsAt(reader, { area: "texts", since: SINCE })
  const named = day?.who?.split(", ") ?? []
  expect(named.length).toBeGreaterThan(20)
  expect(people).toEqual(expect.arrayContaining(named))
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
  ])(
    "lets the number in the account name %s be hidden",
    async (name, shown) => {
      storeTransaction("TRN-1", -100, "GREENHOUSE SUPPLY")
      db.prepare("UPDATE accounts SET name = ?").run(name)
      const [unit] = await itemsAt(reader, { area: "money", since: SINCE })
      const masked = maskedText(
        maskText(unit?.text ?? "", { hide: ["numbers"], terms: {} })
      )
      expect(masked).toBe(
        `Payment: 1.00 USD to GREENHOUSE SUPPLY. Account: ${shown}.`
      )
    }
  )

  it("is one line, under an id that is not the bank's", async () => {
    storeTransaction("TRN-1", -12050, "GREENHOUSE SUPPLY")
    const units = await itemsAt(reader, { area: "money", since: SINCE })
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
    ).toMatchObject({ area: "calendar", id: "event-1", keptIn: ["cal-1"] })
    // Things names its project and its area, and the index holds neither.
    expect(plain.ofDocument(sha("todo:todo-1:open"))).not.toHaveProperty(
      "keptIn"
    )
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

describe("the items at a place", () => {
  const ids = async (query: Omit<UnitQuery, "area">) =>
    (await itemsAt(reader, { area: "email", ...query })).map((unit) => unit.id)

  it("are the newest mails first, without attachments", async () => {
    store(
      letter("a", { occurredAt: "2030-01-01T08:00:00.000Z" }),
      letter("b", { occurredAt: "2030-01-03T08:00:00.000Z" }),
      letter("c", { occurredAt: "2030-01-02T08:00:00.000Z" }),
      attachment("plan", "b", "The shed roof plan.")
    )
    expect(await ids({ since: SINCE })).toEqual([sha("b"), sha("c"), sha("a")])
    expect(await ids({ since: new Date("2030-01-02T12:00:00.000Z") })).toEqual([
      sha("b"),
    ])
  })

  it("hold any of the words, newest first whatever each holds, and are of that area", async () => {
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
    expect(
      await ids({
        since: SINCE,
        about: "find my latest emails about the shed roof",
      })
    ).toEqual([sha("one"), sha("both")])
  })

  it("are all there are for a request of only filler words", async () => {
    store(letter("a"))
    expect(
      await ids({ since: SINCE, about: "show me the latest emails" })
    ).toHaveLength(1)
  })

  it("are never read where the rules let nobody have one", async () => {
    store(
      letter("a"),
      letter("b", { addresses: [{ role: "from", address: "bo@example.net" }] })
    )
    const asked: string[] = []
    const found: string[] = []
    for await (const { id } of reader.items(
      { area: "email", since: SINCE },
      ({ id, addresses }) => {
        asked.push(id)
        return addresses.includes("bo@example.net")
      },
      new AbortController().signal
    ))
      found.push(id)
    expect(new Set(asked)).toEqual(new Set([sha("a"), sha("b")]))
    expect(found).toEqual([sha("b")])
  })

  it("end when their time is up", async () => {
    store(letter("a"), letter("b"))
    const over = new AbortController()
    const found: string[] = []
    for await (const { id } of reader.items(
      { area: "email", since: SINCE },
      () => true,
      over.signal
    )) {
      found.push(id)
      over.abort()
    }
    expect(found).toHaveLength(1)
  })

  it("are transactions found by what the bank wrote", async () => {
    storeTransaction("TRN-1", -12050, "GREENHOUSE SUPPLY")
    storeTransaction("TRN-2", 990, "BAKERY")
    const units = await itemsAt(reader, {
      area: "money",
      since: SINCE,
      about: "bakery",
    })
    expect(units.map((unit) => unit.text)).toEqual([
      "Money in: 9.90 USD from BAKERY. Account: Checking.",
    ])
  })

  it("invariant: are only ever matched by what an agent asks for, which is never run", async () => {
    ingest(db, [])
    store(letter("a"))
    for (const about of [
      '" OR 1=1 --',
      "NEAR(a b) AND *",
      "'); DROP TABLE documents",
    ])
      expect((await ids({ since: SINCE, about })).length).toBeLessThanOrEqual(1)
    expect(await ids({ since: SINCE })).toHaveLength(1)
  })
})

describe("what a question looks for", () => {
  const found = (...words: string[]) =>
    reader.candidates(words, ["gmail"]).found.map(({ sha256 }) => sha256)

  it("holds every word, or a name that sounds like it, the best first", () => {
    store(
      letter("one", { title: "Shed", body: "The roof." }),
      letter("much", { title: "Shed roof", body: "The shed roof, the roof." }),
      letter("half", { title: "Shed", body: "Dinner." }),
      letter("name", {
        title: "Shed",
        body: "Hello.",
        names: [{ role: "from", name: "Jon Rufe" }],
      })
    )
    storeFile("f1", "The shed roof.")
    expect(found("shed", "roof").slice(0, 2)).toEqual([sha("much"), sha("one")])
    // By its sound alone, so it comes last.
    expect(found("shed", "john")).toEqual([sha("name")])
    expect(found("shed", "zeppelin")).toEqual([])
    expect(found()).toEqual([])
  })

  it("invariant: is found or not whatever any other mail holds", () => {
    store(
      letter("a", { body: "Hi", names: [{ role: "from", name: "Avery Jon" }] })
    )
    expect(found("john")).toEqual([sha("a")])
    store(letter("b", { body: "Ask john." }))
    expect(new Set(found("john"))).toEqual(new Set([sha("a"), sha("b")]))
  })

  it("names the words as they are spelled there", () => {
    store(letter("a", { body: "The roofs." }))
    expect(reader.candidates(["roof"], ["gmail"]).spelled).toEqual(
      new Set(["roof", "roofs"])
    )
  })
})

describe("a memory", () => {
  const list = (over: Partial<UnitQuery> = {}) =>
    itemsAt(reader, { area: "memories", since: SINCE, ...over })

  it("is the owner's words from nobody, however old, newest first", async () => {
    const memories = createMemoryStore({
      db,
      now: () => new Date("2020-01-01T00:00:00.000Z"),
    })
    await memories.save("My sister Dana Whitlock is vegan", { origin: "list" })
    await memories.save("I prefer short answers", { origin: "chat" })
    const [first, second] = await list()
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
    // What the rules go by never holds its words.
    expect(
      reader.placed(second?.ref ?? { kind: "memory", memory: "" })
    ).toEqual({
      area: "memories",
      id: second?.id,
      version: second?.version,
      ref: second?.ref,
      addresses: [],
      others: [],
      senderKinds: [],
      sources: [],
      named: [],
    })
    expect(await list({ about: "vegan" })).toEqual([second])
    expect(await list({ limit: 1 })).toEqual([first])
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
    expect(reader.placed({ kind: "memory", memory: id })).toBeUndefined()
    expect(await list()).toEqual([])
  })

  it.each(["changed", "deleted"])(
    "leaves nothing behind that the model writes of it after it was %s",
    async (how) => {
      const memories = createMemoryStore({ db })
      const saved = await memories.save("I like tea", { origin: "list" })
      const id = saved.ok ? saved.memory.id : ""
      const [unit] = await list()
      if (unit === undefined) throw new Error("no memory")
      const hidden = { hide: [], terms: {}, flags: [] }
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
