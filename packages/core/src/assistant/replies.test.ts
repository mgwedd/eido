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

async function obligation(
  id: string,
  doc: Partial<IndexedDocument>,
  direction: ObligationDirection | undefined,
  status: "open" | "done" = "open"
): Promise<void> {
  const [docId = ""] = addDocs(db, [testDoc(id, { entityId, ...doc })])
  await insertObligation(db, {
    entityId,
    party: `${id}@example.invalid`,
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
  names: IndexedDocument["names"] = []
): Partial<IndexedDocument> => ({
  ...(title === undefined ? {} : { title }),
  ...(occurredAt === undefined ? {} : { occurredAt }),
  names,
  addresses: [{ role: "from", address: "sender@example.invalid" }],
})

describe("replyTracking", () => {
  test("counts open replies per direction, oldest first, with the counterparty's name and the subject", async () => {
    await obligation(
      "a",
      mail("Venue options", "2026-03-18T09:00:00Z", [
        { role: "to", name: "Morgan Lee" },
        { role: "from", name: "Avery Quinn" },
      ]),
      "owed"
    )
    await obligation(
      "b",
      mail("Quarterly plan", "2026-03-11T08:00:00Z", [
        { role: "from", name: "Owner Name" },
        { role: "cc", name: "Casey Park" },
        { role: "to", name: "Rowan Hale" },
      ]),
      "waiting"
    )
    await obligation(
      "c",
      mail(undefined, "2026-03-15T12:00:00Z", [
        { role: "from", name: "c@example.invalid" },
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

    const tracking = replyTracking(db, NOW)
    expect(tracking).toEqual({
      owed: { count: 3, oldestDays: 5 },
      waiting: { count: 1, oldestDays: 9 },
      threads: [
        {
          direction: "waiting",
          counterparty: "Rowan Hale",
          subject: "Quarterly plan",
          days: 9,
        },
        { direction: "owed", counterparty: null, subject: null, days: 5 },
        {
          direction: "owed",
          counterparty: "Avery Quinn",
          subject: "Venue options",
          days: 2,
        },
        {
          direction: "owed",
          counterparty: null,
          subject: "No date",
          days: null,
        },
      ],
    })
    expect(validateGateAssistantReplyTracking(tracking).ok).toBe(true)
    expect(JSON.stringify(tracking)).not.toContain("@")
  })

  test("reports nothing open as zero counts and no ages", () => {
    expect(replyTracking(db, NOW)).toEqual({
      owed: { count: 0, oldestDays: null },
      waiting: { count: 0, oldestDays: null },
      threads: [],
    })
  })

  test("cuts long names and subjects to the gate's limits", async () => {
    await obligation(
      "long",
      mail(`  ${"s".repeat(250)}  `, "2026-03-19T12:00:00Z", [
        { role: "from", name: "n".repeat(150) },
      ]),
      "owed"
    )
    const [thread] = replyTracking(db, NOW).threads
    expect(thread?.subject).toBe("s".repeat(200))
    expect(thread?.counterparty).toBe("n".repeat(100))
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
    const tracking = replyTracking(db, new Date("2026-03-31T00:00:00Z"))
    expect(tracking.owed).toEqual({ count: 26, oldestDays: 30 })
    expect(tracking.threads).toHaveLength(25)
    expect(tracking.threads.at(-1)?.subject).toBe("T24")
  })
})
