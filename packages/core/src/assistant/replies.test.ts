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
  test("says nothing about a text conversation, not even that one waits", async () => {
    await obligation(
      "text",
      { source: "messages", occurredAt: "2026-03-18T09:00:00Z" },
      "owed"
    )
    expect(replyTracking(db, NOW, () => false)).toMatchObject({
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

    const tracking = replyTracking(db, NOW, () => false)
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

  test("says of each thread whether its own mail was judged sensitive", async () => {
    await obligation("a", mail("One", "2026-03-18T09:00:00Z"), "owed")
    await obligation("b", mail("Two", "2026-03-19T09:00:00Z"), "owed")
    const titleOf = (sha256: string) =>
      db
        .prepare("SELECT title FROM document_text WHERE sha256 = ?")
        .get(sha256)?.["title"]
    expect(
      replyTracking(db, NOW, (sha256) => titleOf(sha256) === "Two").threads.map(
        ({ subject, sensitive }) => [subject, sensitive]
      )
    ).toEqual([
      ["One", false],
      ["Two", true],
    ])
  })

  test("reports nothing open as zero counts and no ages", () => {
    expect(replyTracking(db, NOW, () => false)).toEqual({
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
    const [thread] = replyTracking(db, NOW, () => false).threads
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
    expect(replyTracking(db, NOW, () => false).threads).toEqual([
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
    expect(
      replyTracking(db, NOW, () => false).threads[0]?.counterparty
    ).toBeNull()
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
    expect(replyTracking(db, NOW, () => false).threads).toEqual([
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
    const tracking = replyTracking(
      db,
      new Date("2026-03-31T00:00:00Z"),
      () => false
    )
    expect(tracking.owed).toEqual({ count: 26, oldestDays: 30 })
    expect(tracking.threads).toHaveLength(25)
    expect(tracking.threads.at(-1)?.subject).toBe("T24")
  })
})
