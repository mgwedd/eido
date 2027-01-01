import type { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, it } from "vitest"
import { markSentComplete, recordSentMail } from "../connectors/mail/sent"
import {
  GROUP_CHAT,
  MIRA,
  TOBIN,
  chatWith,
  namePeople,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { attachment, sha } from "../context/context.test-support"
import type { IndexedDocument } from "../index/ingest"
import type { MailSignalKind } from "../index/mail-signals"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import {
  itemsAt,
  layer,
  line,
  nothingUnasked,
  personGroup,
  senderGroup,
  topicGroup,
} from "./access.test-support"
import { factsOf } from "./facts"
import { accessTo } from "./rules"
import { createUnitReader } from "./units"
import type { UnitReader } from "./units"

// Who on an item can open it (ADR 0023). Anyone can write a mail that names someone the owner
// opened, copy them in, or forge them as its sender: none of that may open the mail.

const OWNER = "owner@example.net"
const DANA = "dana@greenhouse.example"
const EVE = "eve@evil.example"
const none = { topics: [], unjudged: [] }
let db: DatabaseSync
let entityId: string
let reader: UnitReader

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  reader = createUnitReader(db, () => new Set([OWNER]), nothingUnasked)
  markSentComplete(db, "gmail")
})

type Role = NonNullable<IndexedDocument["addresses"]>[number]["role"]
interface Letter {
  people: Partial<Record<Role, string[]>>
  id?: string
  signals?: MailSignalKind[]
  /** Whether the provider's check shows it is from its sender; `never` when it was not looked at. */
  shown?: boolean | "never"
  thread?: string
}

const letter = ({
  id = "m1",
  people,
  signals = [],
  shown = true,
  thread,
}: Letter): IndexedDocument => ({
  sha256: sha(id),
  source: "gmail",
  sourceRef: id,
  mime: "message/rfc822",
  entityId,
  title: "Plot",
  body: `Letter ${id}`,
  occurredAt: "2030-01-05T08:00:00.000Z",
  headers: {
    messageId: `<${id}@example.invalid>`,
    references: [],
    ...(thread === undefined ? {} : { threadId: thread }),
  },
  addresses: Object.entries({
    from: [DANA],
    to: [OWNER],
    ...people,
  }).flatMap(([role, list]) =>
    list.map((address) => ({ role: role as Role, address }))
  ),
  mailFacts: { listUnsubscribe: false },
  mailSignals: signals.map((kind) => ({ kind, detail: "fail" })),
  ...(shown === "never" ? {} : { senderVouched: shown }),
})

/** What a remote agent sees of a mail when the area gives `area` and the line about Dana `see`. */
function seen(
  mail: Letter | string,
  thing: string,
  see: number,
  area: number
): number {
  if (typeof mail !== "string") addDocs(db, [letter(mail)])
  const unit = reader.ofDocument(
    typeof mail === "string" ? mail : sha(mail.id ?? "m1")
  )
  if (unit === undefined) throw new Error("expected the mail")
  const rules = layer(
    [line("area:email", area), line(thing, see)],
    [
      personGroup("dana", [DANA]),
      { ...personGroup("greenhouse", ["greenhouse.example"]), kind: "company" },
      senderGroup("known", ["written"]),
      topicGroup("garden", "Garden", ["email"]),
    ]
  )
  const about = { topics: [{ group: "garden", sure: 100 }], unjudged: [] }
  return accessTo([rules], unit, about, "claude").see
}

const THINGS = [
  "group:dana",
  "group:greenhouse",
  "group:garden+dana",
  "group:garden+greenhouse",
]

describe.each(THINGS)("invariant: a line for %s", (thing) => {
  it("opens a mail they really sent", () => {
    expect(seen({ people: {} }, thing, 100, 5)).toBe(100)
    expect(seen(sha("m1"), thing, 0, 45)).toBe(0)
  })

  it.each<[string, Letter]>([
    ["copies them in", { people: { from: [EVE], cc: [DANA] } }],
    ["is also sent to them", { people: { from: [EVE], to: [OWNER, DANA] } }],
    ["asks to answer them", { people: { from: [EVE], reply_to: [DANA] } }],
    ["forges them, by SPF", { people: {}, signals: ["spf_fail"] }],
    ["forges them, by DKIM", { people: {}, signals: ["dkim_fail"] }],
    ["forges them, by DMARC", { people: {}, signals: ["dmarc_fail"] }],
    ["nothing shows to be theirs", { people: {}, shown: false }],
    ["was stored before that was checked", { people: {}, shown: "never" }],
    ["names two senders", { people: { from: [DANA, EVE] } }],
    ["names two senders, them last", { people: { from: [EVE, DANA] } }],
    [
      "is forged as the owner's own, to them",
      { people: { from: [OWNER], to: [DANA] } },
    ],
  ])("does not open one that %s, and still closes it", (_, mail) => {
    expect(seen(mail, thing, 100, 5)).toBe(5)
    expect(seen(sha("m1"), thing, 0, 45)).toBe(0)
  })

  it.each([
    `"${DANA}" <${EVE}>`,
    `${DANA} <${EVE}>`,
    `<${DANA}> <${EVE}>`,
    `${EVE} (${DANA})`,
  ])("does not open one from %s", (from) => {
    expect(seen({ people: { from: [from] } }, thing, 100, 5)).toBe(5)
  })

  it("does not open what a stranger adds to a thread with them", () => {
    const thread = "t1"
    addDocs(db, [
      letter({ id: "first", people: { cc: [EVE] }, thread }),
      letter({ id: "added", people: { from: [EVE], cc: [DANA] }, thread }),
    ])
    expect(seen(sha("first"), thing, 100, 5)).toBe(100)
    expect(seen(sha("added"), thing, 100, 5)).toBe(5)
  })

  it("opens what the owner sent to them, not what they were copied in on", () => {
    addDocs(db, [
      letter({ id: "to", people: { from: [OWNER], to: [EVE, DANA] } }),
      letter({
        id: "cc",
        people: { from: [OWNER], to: [EVE], cc: [DANA], reply_to: [DANA] },
      }),
    ])
    recordSentMail(db, [sha("to"), sha("cc")])
    expect(seen(sha("to"), thing, 100, 5)).toBe(100)
    expect(seen(sha("cc"), thing, 100, 5)).toBe(5)
    expect(seen(sha("cc"), thing, 0, 45)).toBe(0)
  })
})

it("invariant: a kind of sender opens no mail whose sender is forged", () => {
  addDocs(db, [letter({ id: "s1", people: { from: [OWNER], to: [DANA] } })])
  recordSentMail(db, [sha("s1")])
  expect(seen({ people: {} }, "group:known", 100, 5)).toBe(100)
  const forged: Letter = { id: "m2", people: {}, signals: ["spf_fail"] }
  expect(seen(forged, "group:known", 100, 5)).toBe(5)
  expect(seen(forged, "group:garden+known", 100, 5)).toBe(5)
  const unclear: Letter = { id: "m3", people: {}, shown: false }
  expect(seen(unclear, "group:known", 100, 5)).toBe(5)
})

it("invariant: someone the owner opened opens no group chat a stranger is in", async () => {
  await syncTexts(db, entityId, [
    text("d1", "2030-01-04T09:00:00.000Z", "Just us"),
    text("g1", "2030-01-05T09:00:00.000Z", "Hello", { chat: GROUP_CHAT }),
    text("g2", "2030-01-05T09:01:00.000Z", "Hi both", {
      chat: GROUP_CHAT,
      sender: TOBIN,
    }),
  ])
  namePeople(db, [chatWith(GROUP_CHAT, { [MIRA]: null, [TOBIN]: null })])
  const units = await itemsAt(reader, {
    area: "texts",
    since: new Date("2030-01-01T00:00:00.000Z"),
  })
  const of = (see: number, area: number) =>
    units.map(
      (unit) =>
        accessTo(
          [
            layer(
              [line("area:texts", area), line("group:mira", see)],
              [personGroup("mira", [MIRA])]
            ),
          ],
          unit,
          none,
          "claude"
        ).see
    )
  expect(units.map(({ others }) => others)).toEqual([[MIRA, TOBIN], []])
  expect(of(100, 5)).toEqual([5, 100])
  expect(of(0, 45)).toEqual([0, 0])
})

describe("invariant: an attachment gets no more than its mail", () => {
  const see = (...lines: [string, number][]): number => {
    addDocs(db, [
      letter({ people: {} }),
      { ...attachment("a1", "m1", "The plan"), entityId },
    ])
    const unit = reader.ofDocument(sha("a1"))
    if (unit === undefined) throw new Error("expected the attachment")
    expect(factsOf(unit)).toMatchObject({
      addresses: [DANA],
      partOf: sha("m1"),
    })
    return accessTo(
      [layer(lines.map(([thing, level]) => line(thing, level)))],
      unit,
      none,
      "claude"
    ).see
  }

  it("by a line for either of them", () => {
    const mail = `item:email:${sha("m1")}`
    const file = `item:email:${sha("a1")}`
    expect(see(["area:email", 45], [mail, 0])).toBe(0)
    expect(see(["area:email", 45], [file, 0])).toBe(0)
    expect(see(["area:email", 45], [file, 100])).toBe(45)
    expect(see(["area:email", 45], [file, 100], [mail, 100])).toBe(100)
  })
})
