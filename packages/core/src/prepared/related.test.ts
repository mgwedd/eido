import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
  attachment,
  indexEvents,
  mail,
  sha,
} from "../context/context.test-support"
import type { MailSpec } from "../context/context.test-support"
import { threadKeyOf } from "../digest/thread"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { findRelated, referencesIn } from "./related"
import type { RelatedItem } from "./related"
import { threadMails } from "./thread"

let db: DatabaseSync
let entityId: string
let otherEntity: string

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  otherEntity = fixture.company.id
})
afterEach(() => {
  db.close()
})

const store = (
  spec: Partial<MailSpec> & { id: string; body: string },
  entity = entityId,
  source = "gmail"
): void => {
  addDocs(db, [
    {
      ...mail({
        date: "2030-01-05T08:00:00.000Z",
        from: "Dov Pellam",
        subject: "Something else",
        threadId: `t-${spec.id}`,
        ...spec,
      }),
      source,
      entityId: entity,
    },
  ])
}

function related(): Omit<RelatedItem, "excerpt" | "from">[] {
  const key = threadKeyOf(db, sha("own"))
  if (key === undefined) throw new Error("no thread")
  return findRelated(
    db,
    key,
    threadMails(db, key),
    "cleo.varn@example.invalid"
  ).map(({ documentId, source, title, date, reason, detail }) => ({
    documentId,
    source,
    title,
    date,
    reason,
    detail,
  }))
}
const reasons = (): [string, string][] =>
  related().map((item) => [item.documentId, item.reason])

const own = (over: Partial<MailSpec> = {}): void =>
  store({
    id: "own",
    from: "Cleo Varn",
    subject: "Re: Roof repair estimate",
    body: "About invoice INV-20417, can you confirm?",
    ...over,
  })

describe("referencesIn", () => {
  test("finds labelled numbers and codes, once each, and no dates", () => {
    expect(
      referencesIn(
        "Invoice no. 882041 and case AB-1234, again ab-1234, due 2030-03-01, order for 12 chairs"
      )
    ).toEqual(["882041", "AB-1234"])
  })
})

describe("findRelated", () => {
  test("names each other thread once, with its strongest reason first", () => {
    own()
    store({ id: "by-subject", subject: "Roof repair estimate", body: "Lorem." })
    store({ id: "by-person", from: "Cleo Varn", body: "Lorem." })
    store({ id: "by-words", body: "The repair of the roof has an estimate." })
    store({
      id: "by-number",
      subject: "Roof repair estimate",
      body: "Attached is INV-20417.",
    })
    store({ id: "unrelated", body: "Lorem ipsum." })
    expect(related()[0]).toEqual({
      documentId: sha("by-number"),
      source: "gmail",
      title: "Roof repair estimate",
      date: "2030-01-05T08:00:00.000Z",
      reason: "same_reference",
      detail: "INV-20417",
    })
    expect(reasons()).toEqual([
      [sha("by-number"), "same_reference"],
      [sha("by-subject"), "same_subject"],
      [sha("by-person"), "same_person"],
      [sha("by-words"), "search_match"],
    ])
  })

  test("leaves out the thread itself, its attachments and copies of its mail", () => {
    own()
    store({ id: "own-2", body: "INV-20417 again", threadId: "t-own" })
    addDocs(db, [{ ...attachment("file", "own", "INV-20417"), entityId }])
    store(
      {
        id: "copy",
        body: "About INV-20417",
        messageId: "<own@example.invalid>",
      },
      entityId,
      "proton"
    )
    expect(related()).toEqual([])
  })

  test("never reaches another entity", () => {
    own()
    store({ id: "theirs", from: "Cleo Varn", body: "INV-20417" }, otherEntity)
    expect(related()).toEqual([])
  })

  test("dates an all-day event with the day it is written with", () => {
    own({ subject: "Hi", body: "About INV-20417" })
    indexEvents(
      db,
      [
        {
          uid: "day",
          title: "Pay INV-20417",
          start: "2030-03-02T00:00:00+13:00",
          end: "2030-03-03T00:00:00+13:00",
          allDay: true,
        },
      ],
      entityId
    )
    expect(related().map(({ date }) => date)).toEqual(["2030-03-02"])
  })

  test("needs the whole reference number, not its parts", () => {
    own({ subject: "Hi", body: "Case AB-12345-7 please" })
    store({ id: "parts", body: "AB 7 and 12345 apart" })
    expect(related()).toEqual([])
  })

  test("stops at five items and two for the same person", () => {
    own()
    for (const n of ["1", "2", "3"])
      store({ id: `person-${n}`, from: "Cleo Varn", body: "Lorem." })
    expect(reasons().map(([, reason]) => reason)).toEqual([
      "same_person",
      "same_person",
    ])
    for (const n of ["1", "2", "3", "4", "5", "6"])
      store({ id: `ref-${n}`, body: "See INV-20417." })
    expect(reasons().map(([, reason]) => reason)).toEqual(
      Array<string>(5).fill("same_reference")
    )
  })
})
