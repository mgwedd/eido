import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, test } from "vitest"
import { markSentComplete } from "../connectors/mail/sent"
import {
  MIRA,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { syncReplyObligations } from "../obligations/replies"
import { syncTextObligations } from "../obligations/texts"
import { letters, ME, NOW, owed } from "./mail.test-support"
import { setSenderMark } from "./marks"

const ADA = "ada@example.invalid"

let db: DatabaseSync
let entityId: string

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  markSentComplete(db, "gmail")
  markSentComplete(db, "proton")
})
afterEach(() => db.close())

const mailPass = (): Promise<unknown> =>
  syncReplyObligations(NOW, {
    timezone: "Etc/UTC",
    db,
    me: [ME],
    repliesOwed: { afterDays: 2 },
    waitingOn: { afterDays: 5 },
    excludeSenders: [],
  })
const textPass = (): Promise<unknown> =>
  syncTextObligations(NOW, {
    db,
    ownerName: "",
    timezone: "Etc/UTC",
    excludeSenders: [],
  })

const rows = (): unknown[] =>
  db
    .prepare("SELECT party, status FROM obligations ORDER BY id")
    .all()
    .map((row) => [row["party"], row["status"]])

const ask = (id: string, from: string): void =>
  letters(db, entityId, [
    { id, from, day: "2030-02-20", body: "Can you send the plan?" },
  ])

test("a marked sender's reply is dismissed and no later pass brings one back", async () => {
  ask("first", "Ada@example.invalid")
  ask("other", "cleo@example.invalid")
  await mailPass()
  expect(await setSenderMark(db, " ADA@example.invalid ", true, NOW)).toBe(1)
  ask("second", ADA)
  await mailPass()
  await mailPass()
  expect(rows()).toEqual([
    ["Ada@example.invalid", "dismissed"],
    ["cleo@example.invalid", "open"],
  ])
})

test("the same holds for a text conversation", async () => {
  const send = (id: string, day: string): Promise<void> =>
    syncTexts(db, entityId, [text(id, day, "Can you call me?")])
  await send("first", "2030-03-01T08:00:00Z")
  await textPass()
  expect(rows()).toEqual([[MIRA, "open"]])
  expect(await setSenderMark(db, MIRA, true, NOW)).toBe(1)
  await send("second", "2030-03-01T09:00:00Z")
  await textPass()
  expect(rows()).toEqual([[MIRA, "dismissed"]])
})

test("clearing a mark leaves what it dismissed, and new mail counts again", async () => {
  ask("first", ADA)
  await mailPass()
  await setSenderMark(db, ADA, true, NOW)
  expect(await setSenderMark(db, ADA, false, NOW)).toBe(0)
  await mailPass()
  expect(rows()).toEqual([[ADA, "dismissed"]])
  ask("second", ADA)
  await mailPass()
  expect(rows()).toEqual([
    [ADA, "dismissed"],
    [ADA, "open"],
  ])
})

test("a mark is stored with its dismissals or not at all", async () => {
  ask("first", ADA)
  await owed(db, entityId, "first", ADA)
  db.exec(
    `CREATE TRIGGER refuse BEFORE UPDATE ON obligations
     BEGIN SELECT RAISE(ABORT, 'refused'); END`
  )
  await expect(setSenderMark(db, ADA, true, NOW)).rejects.toThrow("refused")
  expect(db.prepare("SELECT * FROM mail_sender_marks").all()).toEqual([])
})
