import type { DatabaseSync } from "node:sqlite"
import { validateGateAssistantReplyTracking } from "@eido/schemas"
import { beforeEach, describe, expect, test } from "vitest"
import type { IndexedDocument } from "../index/ingest"
import { addDocs, ledgerFixture, testDoc } from "../ledger/ledger.test-support"
import { insertObligation } from "../ledger/store"
import type { ObligationDirection } from "../ledger/types"
import { MAX_THREADS, replyTracking } from "./replies"

const NOW = new Date("2026-03-20T12:00:00Z")

let db: DatabaseSync
let entityId: string

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})

/** No thread is sensitive, unless a test says so. */
const judged = (): boolean => false

const OWNER = "owner@example.invalid"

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
      ...rest,
      names: people.map(({ role, name, address }) => ({
        role,
        name: name ?? address,
      })),
      addresses: people.map(({ role, address }) => ({ role, address })),
    }),
  ])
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
    const { threads } = replyTracking(
      db,
      NOW,
      (id) => id === String(first?.["doc_id"])
    )
    expect(threads.map(({ sensitive }) => sensitive)).toEqual([true, false])
  })

  test("says nothing about a text conversation, not even that one waits", async () => {
    await obligation(
      "text",
      { source: "messages", occurredAt: "2026-03-18T09:00:00Z" },
      "owed"
    )
    expect(replyTracking(db, NOW, judged)).toMatchObject({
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

    const tracking = replyTracking(db, NOW, judged)
    expect(tracking).toEqual({
      owed: { count: 3, oldestDays: 5 },
      waiting: { count: 1, oldestDays: 9 },
      threads: [
        {
          direction: "waiting",
          counterparty: "Rowan Hale",
          subject: "Quarterly plan",
          days: 9,
          sensitive: false,
        },
        {
          direction: "owed",
          counterparty: null,
          subject: null,
          days: 5,
          sensitive: false,
        },
        {
          direction: "owed",
          counterparty: "Avery Quinn",
          subject: "Venue options",
          days: 2,
          sensitive: false,
        },
        {
          direction: "owed",
          counterparty: null,
          subject: "No date",
          days: null,
          sensitive: false,
        },
      ],
    })
    expect(validateGateAssistantReplyTracking(tracking).ok).toBe(true)
    expect(JSON.stringify(tracking)).not.toContain("@")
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
      const [thread] = replyTracking(db, NOW, judged).threads
      expect(thread?.subject).toContain("[hidden]")
      expect(thread?.subject).not.toContain("velvetharbor")
    }
  )

  test("reports nothing open as zero counts and no ages", () => {
    expect(replyTracking(db, NOW, judged)).toEqual({
      owed: { count: 0, oldestDays: null },
      waiting: { count: 0, oldestDays: null },
      threads: [],
    })
  })

  test("cuts long names and subjects to the gate's limits", async () => {
    await obligation(
      "long",
      mail(`  ${"s".repeat(250)}  `, "2026-03-19T12:00:00Z", [
        { role: "from", name: "n".repeat(150), address: "n@example.invalid" },
      ]),
      "owed"
    )
    const [thread] = replyTracking(db, NOW, judged).threads
    expect(thread?.subject).toBe("s".repeat(200))
    expect(thread?.counterparty).toBe("n".repeat(100))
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
    expect(replyTracking(db, NOW, judged).threads).toEqual([
      {
        direction: "waiting",
        counterparty: "Morgan Lee",
        subject: "Seating plan",
        days: 3,
        sensitive: false,
      },
    ])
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
    expect(replyTracking(db, NOW, judged).threads[0]?.counterparty).toBeNull()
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
    expect(replyTracking(db, NOW, judged).threads).toEqual([
      {
        direction: "owed",
        counterparty: null,
        subject: null,
        days: 1,
        sensitive: false,
      },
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
    const tracking = replyTracking(db, new Date("2026-03-31T00:00:00Z"), judged)
    expect(tracking.owed).toEqual({ count: 26, oldestDays: 30 })
    expect(tracking.threads).toHaveLength(25)
    expect(tracking.threads.at(-1)?.subject).toBe("T24")
  })
})
