import type { DatabaseSync } from "node:sqlite"
import {
  maskedText,
  maskText,
  validateGateAssistantReplyTracking,
} from "@eido/schemas"
import type { AccessHide, GateAssistantReplyTracking } from "@eido/schemas"
import { beforeEach, describe, expect, test } from "vitest"
import {
  layer,
  line,
  nothingUnasked,
  personGroup,
  topicGroup,
} from "../access/access.test-support"
import type { ThreadMail } from "../access/look"
import { createUnitReader } from "../access/units"
import { SENSITIVE_TERMS } from "../propose/sensitivity"
import { recordSentMail } from "../connectors/mail/sent"
import type { IndexedDocument } from "../index/ingest"
import { addDocs, ledgerFixture, testDoc } from "../ledger/ledger.test-support"
import { insertObligation } from "../ledger/store"
import type { ObligationDirection } from "../ledger/types"
import { MAX_THREADS, replyTracking } from "./replies"
import type { Asker } from "./replies"

const NOW = new Date("2026-03-20T12:00:00Z")

let db: DatabaseSync
let entityId: string

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})

const askerOf = (rules: ReturnType<typeof layer>): Asker => ({
  party: "claude",
  layers: [rules],
  terms: SENSITIVE_TERMS,
  flags: [],
})
const OPEN = askerOf(layer([line("area:email", 100)]))

const mails = () => createUnitReader(db, () => new Set([OWNER]), nothingUnasked)

/** The mails of a thread by the index, none of them sensitive, unless a test says so. */
const threadOf = (
  mail: string,
  extra: Partial<ThreadMail> = {}
): ThreadMail[] => {
  const reader = mails()
  return reader.threadOf(mail).flatMap(({ ref }) => {
    const placed = reader.placed(ref)
    const matches = { topics: [], unjudged: [] }
    return placed === undefined
      ? []
      : [{ ...placed, matches, sensitive: false, ...extra }]
  })
}

const track = (asker = OPEN, threads = threadOf, now = NOW) =>
  replyTracking(db, now, asker, {
    threadOf: (mail) => threads(mail),
    read: mails().ofDocument,
  })

/** A thread as it is told where every word of it is open. */
const open = (
  told: Omit<
    GateAssistantReplyTracking["threads"][number],
    "see" | "hide" | "mail"
  >
) => ({ ...told, see: 100, hide: [], mail: expect.any(Object) as object })

const OWNER = "owner@example.invalid"

const docOf = (id: string): string =>
  String(
    db
      .prepare("SELECT doc_id FROM obligations WHERE action = ?")
      .get(`Reply to ${id}`)?.["doc_id"]
  )

type Person = { role: "from" | "to" | "cc"; name?: string; address: string }

/**
 * An open reply obligation on a mail message, with the party the obligation index would choose:
 * the first address of the direction's roles that is not the owner's.
 */
async function obligation(
  id: string,
  doc: Partial<IndexedDocument> & { people?: readonly Person[] },
  direction: ObligationDirection | undefined,
  status: "open" | "done" = "open"
): Promise<void> {
  const { people = [], ...rest } = doc
  const [docId = ""] = addDocs(db, [
    testDoc(id, {
      entityId,
      // Without this, no line for whoever sent it opens anything.
      senderVouched: true,
      ...rest,
      names: people.map(({ role, name, address }) => ({
        role,
        name: name ?? address,
      })),
      addresses: people.map(({ role, address }) => ({ role, address })),
    }),
  ])
  if (people.some(({ role, address }) => role === "from" && address === OWNER))
    recordSentMail(db, [docId])
  const roles = direction === "owed" ? ["cc", "from"] : ["cc", "to"]
  const party = [...people]
    .sort((a, b) => a.role.localeCompare(b.role))
    .find((p) => roles.includes(p.role) && p.address !== OWNER)?.address
  await insertObligation(db, {
    entityId,
    ...(party === undefined ? {} : { party }),
    action: `Reply to ${id}`,
    status,
    docId,
    span: { start: 0, end: 4 },
    ...(direction === undefined ? {} : { direction }),
  })
}

const mail = (
  title: string | undefined,
  occurredAt: string | undefined,
  people: readonly Person[] = []
): Partial<IndexedDocument> & { people: readonly Person[] } => ({
  ...(title === undefined ? {} : { title }),
  ...(occurredAt === undefined ? {} : { occurredAt }),
  people,
})

describe("replyTracking", () => {
  test("says of each thread whether its mail counts as sensitive", async () => {
    await obligation("a", mail("Plan", "2026-03-18T09:00:00Z"), "owed")
    await obligation("b", mail("Venue", "2026-03-19T09:00:00Z"), "owed")
    const [first] = db
      .prepare("SELECT doc_id FROM obligations WHERE action = 'Reply to a'")
      .all()
    const { threads } = track(OPEN, (id) =>
      threadOf(id, { sensitive: id === String(first?.["doc_id"]) })
    )
    expect(threads.map(({ sensitive }) => sensitive)).toEqual([true, false])
  })

  test("says nothing about a text conversation, not even that one waits", async () => {
    await obligation(
      "text",
      { source: "messages", occurredAt: "2026-03-18T09:00:00Z" },
      "owed"
    )
    expect(track()).toMatchObject({
      owed: { count: 0 },
      threads: [],
    })
  })

  test("counts open replies per direction, oldest first, with the counterparty's name and the subject", async () => {
    await obligation(
      "a",
      mail("Venue options", "2026-03-18T09:00:00Z", [
        { role: "from", name: "Avery Quinn", address: "avery@example.invalid" },
        { role: "to", name: "Owner Name", address: OWNER },
      ]),
      "owed"
    )
    await obligation(
      "b",
      mail("Quarterly plan", "2026-03-11T08:00:00Z", [
        { role: "from", name: "Owner Name", address: OWNER },
        { role: "to", name: "Rowan Hale", address: "rowan@example.invalid" },
      ]),
      "waiting"
    )
    await obligation(
      "c",
      mail(undefined, "2026-03-15T12:00:00Z", [
        { role: "from", address: "c@example.invalid" },
      ]),
      "owed"
    )
    await obligation("d", mail("No date", undefined), "owed")
    await obligation(
      "e",
      mail("Done already", "2026-01-01T00:00:00Z"),
      "owed",
      "done"
    )
    await obligation(
      "f",
      mail("Not a reply", "2026-01-01T00:00:00Z"),
      undefined
    )

    const tracking = track()
    expect(tracking).toEqual({
      owed: { count: 3, oldestDays: 5 },
      waiting: { count: 1, oldestDays: 9 },
      threads: [
        open({
          direction: "waiting",
          counterparty: "Rowan Hale",
          subject: "Quarterly plan",
          titled: "Quarterly plan",
          days: 9,
          sensitive: false,
          person: {
            address: "rowan@example.invalid",
            name: "Rowan Hale",
            who: true,
          },
        }),
        open({
          direction: "owed",
          counterparty: null,
          subject: null,
          days: 5,
          sensitive: false,
          person: { address: "c@example.invalid", who: true },
        }),
        open({
          direction: "owed",
          counterparty: "Avery Quinn",
          subject: "Venue options",
          titled: "Venue options",
          days: 2,
          sensitive: false,
          person: {
            address: "avery@example.invalid",
            name: "Avery Quinn",
            who: true,
            own: true,
          },
        }),
        open({
          direction: "owed",
          counterparty: null,
          subject: "No date",
          titled: "No date",
          days: null,
          sensitive: false,
        }),
      ],
    })
    expect(validateGateAssistantReplyTracking(tracking).ok).toBe(true)
    // Only the facts the gate decides by name an address, and who a stand-in would stand for.
    const told = tracking.threads.map((thread) => ({
      ...thread,
      mail: null,
      person: null,
    }))
    expect(JSON.stringify(told)).not.toContain("@")
    expect(tracking.threads[1]?.mail).toMatchObject({
      addresses: ["c@example.invalid"],
    })
  })

  test.each([
    ["Re: velvetharbor for the cabin", "The wifi password is velvetharbor."],
    ["Re: velvetharbor", "The password is velvetharbor for the cabin."],
    ["Wifi password: velvetharbor", "See the subject."],
  ])(
    "invariant: a password is in no subject: %j over %j",
    async (title, body) => {
      await obligation(
        "a",
        { ...mail(title, "2026-07-01T00:00:00.000Z"), body },
        "owed"
      )
      const [thread] = track().threads
      expect(thread?.subject).toContain("[hidden]")
      expect(thread?.subject).not.toContain("velvetharbor")
    }
  )

  test("reports nothing open as zero counts and no ages", () => {
    expect(track()).toEqual({
      owed: { count: 0, oldestDays: null },
      waiting: { count: 0, oldestDays: null },
      threads: [],
    })
  })

  test("cuts a long subject to the gate's limit, and gives no name that is over it", async () => {
    await obligation(
      "long",
      mail(`  ${"s".repeat(250)}  `, "2026-03-19T12:00:00Z", [
        { role: "from", name: "n".repeat(150), address: "n@example.invalid" },
      ]),
      "owed"
    )
    const [thread] = track().threads
    expect(thread?.subject).toBe("s".repeat(200))
    expect(thread?.counterparty).toBeNull()
  })

  test("names the party the obligation chose, never the owner, whatever order the names come in", async () => {
    await obligation(
      "owner-first",
      mail("Seating plan", "2026-03-17T12:00:00Z", [
        { role: "from", name: "Owner Name", address: OWNER },
        { role: "to", name: "Owner Name", address: OWNER },
        { role: "to", name: "Morgan Lee", address: "morgan@example.invalid" },
        { role: "to", name: "Casey Park", address: "casey@example.invalid" },
      ]),
      "waiting"
    )
    expect(track().threads).toEqual([
      open({
        direction: "waiting",
        counterparty: "Morgan Lee",
        subject: "Seating plan",
        titled: "Seating plan",
        days: 3,
        sensitive: false,
        person: {
          address: "morgan@example.invalid",
          name: "Morgan Lee",
          who: true,
        },
      }),
    ])
  })

  test("invariant: says who the other party is only where eido can vouch for them", async () => {
    const DANA = { name: "Dana Whitlock", address: "dana@yard.example" }
    const at = "2026-03-17T12:00:00Z"
    const owner = { name: "Avery Quinn", address: OWNER }
    // Two senders, so nobody can say who wrote it.
    await obligation(
      "two",
      mail("Two", at, [
        { role: "from", ...DANA },
        { role: "from", name: "Mallory", address: "mallory@evil.example" },
      ]),
      "owed"
    )
    // The owner did not write to whom they only copied in.
    await obligation(
      "copied",
      mail("Copied", at, [
        { role: "from", ...owner },
        { role: "to", name: "Rowan Hale", address: "rowan@yard.example" },
        { role: "cc", ...DANA },
      ]),
      "waiting"
    )
    await obligation(
      "one",
      mail("One", at, [{ role: "from", ...DANA }]),
      "owed"
    )
    const { threads } = track()
    expect(threads.map(({ subject, person }) => [subject, person])).toEqual([
      ["Two", undefined],
      ["Copied", undefined],
      ["One", { ...DANA, who: true, own: true }],
    ])
    expect(threads.map(({ counterparty }) => counterparty)).toEqual(
      Array(3).fill(DANA.name)
    )
  })

  test("gives no name when names and addresses do not line up one to one", async () => {
    const [docId = ""] = addDocs(db, [
      testDoc("short", {
        entityId,
        title: "Menu",
        occurredAt: "2026-03-19T12:00:00Z",
        names: [{ role: "to", name: "Owner Name" }],
        addresses: [
          { role: "to", address: OWNER },
          { role: "to", address: "morgan@example.invalid" },
        ],
      }),
    ])
    await insertObligation(db, {
      entityId,
      party: "morgan@example.invalid",
      action: "Reply",
      status: "open",
      docId,
      span: { start: 0, end: 4 },
      direction: "waiting",
    })
    expect(track().threads[0]?.counterparty).toBeNull()
  })

  test("drops a name or subject that holds an address in a disguised form", async () => {
    await obligation(
      "disguised",
      mail("Write to avery [at] example dot invalid", "2026-03-19T12:00:00Z", [
        {
          role: "from",
          name: "Avery ＠ example．invalid",
          address: "avery@example.invalid",
        },
      ]),
      "owed"
    )
    expect(track().threads).toEqual([
      open({
        direction: "owed",
        counterparty: null,
        subject: null,
        // For the gate alone, which finds by it what a reader wrote.
        titled: "Write to avery [at] example dot invalid",
        days: 1,
        sensitive: false,
        person: { address: "avery@example.invalid", who: true },
      }),
    ])
  })

  test("lists at most the oldest threads while counting every one", async () => {
    for (let i = 0; i <= MAX_THREADS; i++) {
      const day = String(1 + i).padStart(2, "0")
      await obligation(
        `t${String(i)}`,
        mail(`T${String(i)}`, `2026-03-${day}T00:00:00Z`),
        "owed"
      )
    }
    const tracking = track(OPEN, threadOf, new Date("2026-03-31T00:00:00Z"))
    expect(tracking.owed).toEqual({ count: 26, oldestDays: 30 })
    expect(tracking.threads).toHaveLength(25)
    expect(tracking.threads.at(-1)?.subject).toBe("T24")
  })
})

describe("what the rules open of the threads", () => {
  const ADA = "ada@example.com"
  const BEN = "ben@example.com"
  const from = (address: string, name?: string): Person[] => [
    { role: "from", address, ...(name === undefined ? {} : { name }) },
    { role: "to", name: "Owner Name", address: OWNER },
  ]
  const groups = [
    personGroup("ada", [ADA]),
    personGroup("ben", [BEN]),
    topicGroup("garden", "Garden", ["email"]),
  ]
  const by = (...lines: Parameters<typeof line>[]): Asker =>
    askerOf(
      layer(
        lines.map((one) => line(...one)),
        groups
      )
    )
  const names = ({ threads }: GateAssistantReplyTracking) =>
    threads.map(({ counterparty }) => counterparty)

  beforeEach(async () => {
    await obligation(
      "a",
      mail("The plot", "2026-03-01T09:00:00Z", from(ADA, "Ada")),
      "owed"
    )
    await obligation(
      "b",
      mail("The shed roof", "2026-03-11T12:00:00Z", from(BEN, "Ben")),
      "owed"
    )
  })
  const told = (asker: Asker) => track(asker)

  test("invariant: a thread that gives nothing is in no count, no age and no list", () => {
    expect(told(by(["area:email", 100]))).toMatchObject({
      owed: { count: 2, oldestDays: 19 },
    })
    const without = told(by(["area:email", 100], ["group:ada", 0]))
    expect(without).toMatchObject({ owed: { count: 1, oldestDays: 9 } })
    expect(names(without)).toEqual(["Ben"])
    expect(JSON.stringify(without)).not.toMatch(/ada|plot/iu)
    // Rules for someone else open nothing for this one.
    expect(told({ ...by(["area:email", 100]), party: "scout" })).toEqual({
      owed: { count: 0, oldestDays: null },
      waiting: { count: 0, oldestDays: null },
      threads: [],
    })
  })

  test("opens a thread by who it is from alone, and only counts one that is only counted", () => {
    expect(names(told(by(["area:email", 0], ["group:ada", 100])))).toEqual([
      "Ada",
    ])
    expect(told(by(["area:email", 10], ["group:ada", 0]))).toEqual({
      owed: { count: 1, oldestDays: null },
      waiting: { count: 0, oldestDays: null },
      threads: [],
    })
  })

  test("invariant: one closed mail anywhere in a thread closes the thread", () => {
    const joined: typeof threadOf = (id, extra) => [
      ...threadOf(id, extra),
      ...(id === docOf("b") ? threadOf(docOf("a"), extra) : []),
    ]
    const asker = by(["area:email", 100], ["group:ada", 0])
    expect(track(asker, joined).owed.count).toBe(0)
    const hidden = by(["area:email", 100], ["group:ada", 20, ["people"]])
    expect(track(hidden, joined).threads).toMatchObject([
      { counterparty: null, subject: null, see: 20, hide: ["people"] },
      { counterparty: null, subject: null, see: 20, hide: ["people"] },
    ])
  })

  test("closes on a topic by what was judged, and on one nobody judged", () => {
    const asker = by(["area:email", 100], ["group:garden", 0])
    const count = (matches: ThreadMail["matches"]) =>
      track(asker, (id) => threadOf(id, { matches })).owed.count
    expect(
      count({ topics: [{ group: "garden", sure: 2 }], unjudged: [] })
    ).toBe(2)
    expect(count({ topics: [], unjudged: ["garden"] })).toBe(0)
  })

  test("invariant: gives no age that is hidden, and lists those last and in no order of age", async () => {
    for (let i = 0; i < 30; i++)
      await obligation(
        `h${String(i)}`,
        mail(
          `H${String(i)}`,
          `2026-01-01T00:${String(i).padStart(2, "0")}:00Z`,
          from(ADA, "Ada")
        ),
        "owed"
      )
    const { owed, threads } = told(
      by(["area:email", 100], ["group:ada", 100, ["when"]])
    )
    expect(owed).toEqual({ count: 32, oldestDays: 9 })
    expect(threads).toHaveLength(25)
    expect(threads.map(({ days }) => days)).toEqual([
      9,
      ...Array.from({ length: 24 }, () => null),
    ])
    const subjects = threads.slice(1).map(({ subject }) => subject)
    const oldest = Array.from({ length: 24 }, (_, i) => `H${String(i)}`)
    expect(subjects).not.toEqual(oldest)
    expect(new Set(subjects)).not.toEqual(new Set(oldest))
  })

  /** A subject as the gate gives it on, which hides again and knows the names in it. */
  const passedOn = ({
    subject,
    hide,
    names = [],
  }: GateAssistantReplyTracking["threads"][number]) =>
    maskedText(maskText(subject ?? "", { hide, names, terms: {} }))

  test.each<[string, AccessHide, string]>([
    ["a sum", "amounts", "$4,200 for the greenhouse"],
    ["a number", "numbers", "account 4471 2208 for the greenhouse"],
    ["a name", "people", "ada for the greenhouse"],
  ])(
    "invariant: leaves no half of %s in a subject that is cut",
    async (_, hide, ending) => {
      // The cut falls inside what is hidden, where its first part alone reads as nothing private.
      for (let i = 0; i < 14; i++)
        await obligation(
          `cut${String(i)}`,
          mail(
            `${"w".repeat(186 + i)} ${ending}`,
            "2026-03-19T12:00:00Z",
            from(ADA, "Ada")
          ),
          "owed"
        )
      const { threads } = track(by(["area:email", 100, [hide]]))
      const cut = threads
        .map(passedOn)
        .flatMap((text) =>
          text.startsWith("w") ? [text.replace(/^w+/, "")] : []
        )
      expect(cut).toHaveLength(14)
      for (const rest of cut)
        expect(rest).toMatch(/^(?: \[hidden\])?(?: for(?: the)?)?$/)
    }
  )

  test("invariant: tells the gate each name in a subject, for it to hide", async () => {
    await obligation(
      "named",
      mail("lunch with ada", "2026-03-01T08:00:00Z", from(ADA, "Ada")),
      "owed"
    )
    const { threads } = track(by(["area:email", 100, ["people"]]))
    expect(threads[0]?.counterparty).toBeNull()
    expect(threads.map(passedOn)[0]).toBe("lunch with [hidden]")
  })

  test("invariant: gives no subject that holds more names than the gate can be told of", async () => {
    // Two letters each, so that all of them fit an address and a subject.
    const words = Array.from(
      { length: 64 },
      (_, i) => `${"xyz".charAt(i / 26)}${String.fromCharCode(97 + (i % 26))}`
    )
    await obligation(
      "many",
      mail(
        words.join(" "),
        "2026-03-01T08:00:00Z",
        from(`${words.join(".")}@q.example`)
      ),
      "owed"
    )
    await obligation(
      "named",
      mail("lunch with ada", "2026-03-02T08:00:00Z", from(ADA, "Ada")),
      "owed"
    )
    const answer = track(by(["area:email", 100, ["people"]]))
    expect(validateGateAssistantReplyTracking(answer).ok).toBe(true)
    expect(answer.threads.map(passedOn)).toContain("lunch with [hidden]")
  })

  test("invariant: a password that another mail of the thread gives away is in no subject", async () => {
    const headers = { references: [], threadId: "t1" }
    await obligation(
      "asked",
      {
        ...mail("velvetharbor fails", "2026-03-01T08:00:00Z", from(ADA, "Ada")),
        headers,
      },
      "owed"
    )
    addDocs(db, [
      testDoc("said", {
        entityId,
        headers,
        body: "The wifi password is velvetharbor.",
        occurredAt: "2026-02-28T08:00:00Z",
      }),
    ])
    expect(track().threads[0]?.subject).toBe("[hidden] fails")
  })

  test("invariant: one that is the name of whom it is from is left for the gate where people are hidden, and hidden where they show", async () => {
    const headers = { references: [], threadId: "t1" }
    await obligation(
      "asked",
      {
        ...mail(
          "Lovell fails",
          "2026-03-01T08:00:00Z",
          from(ADA, "Ada Lovell")
        ),
        headers,
      },
      "owed"
    )
    addDocs(db, [
      testDoc("said", {
        entityId,
        headers,
        body: "The wifi password is Lovell.",
        occurredAt: "2026-02-28T08:00:00Z",
      }),
    ])
    expect(track().threads[0]).toMatchObject({
      counterparty: "Ada [hidden]",
      subject: "[hidden] fails",
    })
    const hiding = askerOf(layer([line("area:email", 100, ["people"])]))
    expect(track(hiding).threads[0]).toMatchObject({
      counterparty: null,
      subject: "Lovell fails",
    })
  })

  test("invariant: tells the gate each word in a subject of an address someone has in place of a name", async () => {
    await obligation(
      "asked",
      {
        ...mail(
          "lantern fails",
          "2026-03-01T08:00:00Z",
          from("ada@lantern.example")
        ),
        headers: { references: [], threadId: "t1" },
      },
      "owed"
    )
    const { threads } = track(by(["area:email", 100, ["people"]]))
    expect(threads[0]?.names).toEqual(["lantern"])
    expect(threads.map(passedOn)[0]).toBe("[hidden] fails")
  })

  test("leaves out a thread nobody can be given", () => {
    expect(track(OPEN, () => []).owed.count).toBe(0)
  })
})
