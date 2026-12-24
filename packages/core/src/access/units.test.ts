import type { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, it } from "vitest"
import {
  GROUP_CHAT,
  MIRA,
  MIRA_CHAT,
  TOBIN,
  TOBIN_CHAT,
  chatWith,
  nameMira,
  namePeople,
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
import { createUnitReader } from "./units"
import type { UnitReader } from "./units"

const OWNER = "bram.oster@example.invalid"
const SILENT = "+15555550177"
const SINCE = new Date("2030-01-01T00:00:00.000Z")
let db: DatabaseSync
let entityId: string
let reader: UnitReader

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  reader = createUnitReader(db, () => new Set([OWNER]))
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
    subject: "Boat survey",
    body: "The survey is on Tuesday.",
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
      about: "Boat survey",
      when: "2030-01-05T08:00:00.000Z",
      text: "The survey is on Tuesday.",
      length: 25,
      material: "mail",
    })
    expect([...(unit?.addresses ?? [])].sort()).toEqual([
      "ada.quill@example.invalid",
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
    expect(reader.ofDocument(sixty)?.addresses).toHaveLength(60)
    expect(reader.ofDocument(more)).toBeUndefined()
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

  it("gives an attachment the people of its mail, and none without the mail", () => {
    const [, file = "", stray = ""] = store(
      letter("m6"),
      attachment("plan", "m6", "The hull plan."),
      attachment("stray", "gone", "Another plan.")
    )
    expect(reader.ofDocument(file)).toMatchObject({
      area: "email",
      addresses: ["ada.quill@example.invalid"],
      material: "attachment",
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
    expect([...(units[0]?.addresses ?? [])].sort()).toEqual([MIRA, TOBIN])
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

  it("names everyone the gate says is in it by their contacts name, also who never writes", async () => {
    await syncTexts(db, entityId, [
      text("g1", "2030-01-02T09:00:00.000Z", "Hello all", { chat: GROUP_CHAT }),
      ownText("g2", "2030-01-02T10:00:00.000Z", "Hi", { chat: GROUP_CHAT }),
    ])
    namePeople(db, [
      chatWith(
        GROUP_CHAT,
        { [MIRA]: "Zoë O’Brien", [TOBIN]: null, [SILENT]: "Kit Marsh" },
        { title: "Hall crew" }
      ),
    ])
    const [unit] = reader.list({ area: "texts", since: SINCE, limit: 1 }).units
    expect(unit?.addresses).toEqual([MIRA, TOBIN, SILENT])
    expect(unit?.who).toBe(`Zoë O’Brien, ${TOBIN}, Kit Marsh`)
    expect(unit?.text).toBe("Zoë O’Brien: Hello all\nOwner: Hi")
    expect(unit?.names).toEqual([
      MIRA,
      TOBIN,
      SILENT,
      "tobin",
      "Zoë O’Brien",
      "Kit Marsh",
      "zoe",
      "brien",
      "Hall crew",
    ])
  })

  it("does not let a contact be called what the owner's own lines start with", async () => {
    await syncTexts(db, entityId, [
      text("d1", "2030-01-02T09:00:00.000Z", "Send it"),
    ])
    nameMira(db, "OWNER")
    const [unit] = reader.list({ area: "texts", since: SINCE, limit: 1 }).units
    expect(unit?.text).toBe(`OWNER (${MIRA}): Send it`)
  })

  it("is given to nobody when it has more people or names than the gate can be told of", async () => {
    await syncTexts(db, entityId, [
      text("g1", "2030-01-02T09:00:00.000Z", "Hello all", { chat: GROUP_CHAT }),
    ])
    const crowd = (count: number, name: (at: number) => string | null) =>
      namePeople(db, [
        chatWith(
          GROUP_CHAT,
          Object.fromEntries(
            Array.from({ length: count }, (_, at) => [
              `guest${String.fromCharCode(97 + Math.floor(at / 26), 97 + (at % 26))}@example.invalid`,
              name(at),
            ])
          )
        ),
      ])
    const given = () =>
      reader.list({ area: "texts", since: SINCE, limit: 1 }).units.length
    // Mira wrote there, and is no longer in it.
    crowd(59, () => null)
    expect(given()).toBe(1)
    crowd(60, () => null)
    expect(given()).toBe(0)
    crowd(50, (at) => `Guest-Number${String(at)}`)
    expect(given()).toBe(0)
  })

  it("cuts who it is with between people, never inside a number", async () => {
    await syncTexts(db, entityId, [
      text("g1", "2030-01-02T09:00:00.000Z", "Hello all", { chat: GROUP_CHAT }),
    ])
    const numbers = Array.from(
      { length: 32 },
      (_, at) => `+155555501${String(at + 10)}`
    )
    namePeople(db, [
      chatWith(
        GROUP_CHAT,
        Object.fromEntries(numbers.map((number) => [number, null]))
      ),
    ])
    const [unit] = reader.list({ area: "texts", since: SINCE, limit: 1 }).units
    const listed = unit?.who?.split(", ") ?? []
    expect(unit?.who?.length).toBeLessThanOrEqual(300)
    expect(listed).toEqual(numbers.slice(0, listed.length))
    expect(listed.length).toBeGreaterThan(20)
  })

  it("is another version once someone is called something else, or is in it", async () => {
    await syncTexts(db, entityId, [
      text("g1", "2030-01-02T09:00:00.000Z", "Hello all", { chat: GROUP_CHAT }),
    ])
    const versionWith = (
      people: Record<string, string | null>,
      title: string | null = null
    ) => {
      namePeople(db, [chatWith(GROUP_CHAT, people, { group: true, title })])
      return reader.read({ kind: "texts", chat: GROUP_CHAT, day: "2030-01-02" })
        ?.version
    }
    const versions = [
      versionWith({ [MIRA]: null }),
      versionWith({ [MIRA]: "Mira Holt" }),
      versionWith({ [MIRA]: "Mira Vane" }),
      versionWith({ [MIRA]: "Mira Vane", [TOBIN]: null }),
      versionWith({ [MIRA]: "Mira Vane", [TOBIN]: null }, "Hall crew"),
    ]
    expect(new Set(versions).size).toBe(5)
    expect(versionWith({ [MIRA]: "Mira Holt" })).toBe(versions[1])
  })

  it("is gone in every way once its conversation closes", async () => {
    await syncTexts(db, entityId, [
      text("d1", "2030-01-02T09:00:00.000Z", "Lunch?"),
    ])
    nameMira(db)
    const [unit] = reader.list({ area: "texts", since: SINCE, limit: 1 }).units
    if (unit === undefined) throw new Error("no item")
    expect(reader.ofTexts(unit.id)?.who).toBe("Mira Holt")
    await syncTexts(db, entityId, [], [GROUP_CHAT])
    expect(reader.read(unit.ref)).toBeUndefined()
    expect(reader.ofTexts(unit.id)).toBeUndefined()
    expect(
      reader.list({ area: "texts", since: SINCE, limit: 1, about: "mira" })
        .units
    ).toEqual([])
  })

  it("is found by its id alone, also after its first text was edited", async () => {
    const first = text("d1", "2030-01-02T09:00:00.000Z", "Lunch?")
    await syncTexts(db, entityId, [
      first,
      text("d2", "2030-01-02T09:05:00.000Z", "At noon"),
    ])
    store(letter("m"))
    const id = reader.list({ area: "texts", since: SINCE, limit: 1 }).units[0]
      ?.id
    await syncTexts(db, entityId, [
      {
        ...first,
        content: { kind: "text", text: "Dinner?" },
        editedAt: "2030-01-02T09:02:00.000Z",
      },
    ])
    expect(reader.ofTexts(id ?? "")).toMatchObject({
      id,
      text: `${MIRA}: Dinner?\n${MIRA}: At noon`,
    })
    const second = String(
      db
        .prepare("SELECT sha256 FROM documents WHERE source_ref = 'd2'")
        .get()?.["sha256"]
    )
    for (const other of [second, sha("m"), "", MIRA])
      expect(reader.ofTexts(other), other).toBeUndefined()
  })

  it("is found by a whole word of someone's name, newest first, ahead of texts that only speak of them", async () => {
    await syncTexts(db, entityId, [
      text("d1", "2030-01-02T09:00:00.000Z", "Lunch?"),
      ownText("d2", "2030-01-03T09:00:00.000Z", "The ladder is here"),
      text(
        "t1",
        "2030-01-04T09:00:00.000Z",
        "Ladder: Holt called about a ladder",
        {
          chat: TOBIN_CHAT,
          sender: TOBIN,
        }
      ),
    ])
    const found = (about: string) =>
      reader
        .list({ area: "texts", since: SINCE, limit: 5, about })
        .units.map(({ when }) => when?.slice(8, 10))
    expect(found("holt")).toEqual(["04"])
    nameMira(db)
    expect(found("texts from Mira Holt")).toEqual(["03", "02", "04"])
    expect(found("mira ladder")).toEqual(["03", "04", "02"])
    expect(found("ladder")).toEqual(["04", "03"])
    // A near miss is a guess, and a guess at a name is not answered.
    expect(found("mirra")).toEqual([])
    expect(
      reader.list({
        area: "texts",
        since: new Date("2030-01-03T00:00:00.000Z"),
        limit: 5,
        about: "mira",
      }).units
    ).toHaveLength(1)
  })
})

describe("a transaction", () => {
  it("is one line, under an id that is not the bank's", () => {
    storeTransaction("TRN-1", -12050, "HARBOR YACHTS")
    const { units } = reader.list({ area: "money", since: SINCE, limit: 5 })
    expect(units).toHaveLength(1)
    expect(units[0]).toMatchObject({
      who: "HARBOR YACHTS",
      about: "Payment",
      text: "Payment: 120.50 USD to HARBOR YACHTS. Account: Checking.",
      addresses: [],
    })
    expect(JSON.stringify([units[0]?.id, units[0]?.version])).not.toContain(
      "TRN-1"
    )
  })
})

describe("to-dos and events", () => {
  it("go by the id their own app gave them, as the gate knows them", () => {
    const plain = createUnitReader(db, () => new Set())
    const documents = [
      { spec: { id: "todo-1", title: "Call the yard" }, area: "todos" },
    ]
    db.exec("DROP TRIGGER documents_entity_on_insert")
    indexTodos(
      db,
      documents.map(({ spec }) => spec)
    )
    indexEvents(db, [
      { uid: "event-1", title: "Haul out", start: "2030-01-04T09:00:00Z" },
    ])
    expect(plain.ofDocument(sha("todo:todo-1:open"))).toMatchObject({
      area: "todos",
      id: "todo-1",
    })
    expect(
      plain.ofDocument(sha("event:apple-eventkit:event-1:Haul out"))
    ).toMatchObject({ area: "calendar", id: "event-1" })
  })
})

describe("list", () => {
  it("gives the newest mails, without attachments, and says there were more", () => {
    store(
      letter("a", { occurredAt: "2030-01-01T08:00:00.000Z" }),
      letter("b", { occurredAt: "2030-01-03T08:00:00.000Z" }),
      letter("c", { occurredAt: "2030-01-02T08:00:00.000Z" }),
      attachment("plan", "b", "The hull plan.")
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

  it("puts what holds every word before what holds some, and leaves out other areas", () => {
    store(
      letter("both", { title: "Survey", body: "The boat survey is booked." }),
      letter("one", { title: "Hello", body: "The boat is blue." }),
      letter("none", { title: "Hello", body: "Dinner on Sunday." })
    )
    storeFile("f1", "A boat survey report.")
    const { units } = reader.list({
      area: "email",
      since: SINCE,
      limit: 5,
      about: "find my latest emails about the boat survey",
    })
    expect(units.map((unit) => unit.id)).toEqual([sha("both"), sha("one")])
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
    storeTransaction("TRN-1", -12050, "HARBOR YACHTS")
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
