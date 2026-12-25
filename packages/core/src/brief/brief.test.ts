import type { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { addDocs, sha, testDoc } from "../ledger/ledger.test-support"
import { decideEvent, emitEvent } from "../triage/store"
import type { NewEvent } from "../triage/store"
import { writeDigest } from "../digest/cache"
import { CALENDAR_EVENT_MIME } from "../connectors/apple-calendar/sync"
import { MESSAGES_MIME } from "../connectors/messages/sync"
import { UNREAD_MIME } from "../connectors/mail/parse"
import { PROTON_SKIPPED_MIME } from "../connectors/proton/sync"
import { THINGS_MIME } from "../connectors/things/sync"
import {
  coverageLine,
  generateBrief,
  getBrief,
  getLatestBrief,
  scheduleBrief,
} from "./index"
import type { BriefItemLine } from "./index"
import {
  CONFIG,
  NOW,
  fixture,
  markRead,
  putDoc,
  putObligation,
  unconfirmedAmount,
} from "./brief.test-support"
import type { Fixture } from "./brief.test-support"

const IN_WINDOW = "2026-11-02T05:00:00.000Z"
const BEFORE_WINDOW = "2026-10-20T05:00:00.000Z"

let f: Fixture
let db: DatabaseSync

beforeEach(async () => {
  f = await fixture()
  db = f.db
})

const items = (lines: { kind: string }[]): BriefItemLine[] =>
  lines.filter(
    (line): line is BriefItemLine =>
      line.kind !== "more" && line.kind !== "deferred"
  )

/** One overdue, one due, one new undated obligation and one unconfirmed field. */
async function seedLedger(): Promise<void> {
  const old = putDoc(db, f.entityId, "old", BEFORE_WINDOW)
  const fresh = putDoc(db, f.entityId, "fresh", IN_WINDOW)
  const tax = putDoc(db, f.entityId, "tax", BEFORE_WINDOW)
  const invoice = putDoc(db, f.entityId, "invoice", BEFORE_WINDOW)
  await putObligation(db, f.entityId, old, {
    action: "Reply to the landlord",
    party: "Landlord Example",
    dueAt: "2026-10-30",
    span: { start: 4, end: 20, message_id: "m-old" },
  })
  await putObligation(db, f.entityId, tax, {
    action: "Pay the estimated tax",
    dueAt: "2026-11-15",
  })
  await putObligation(db, f.entityId, fresh, { action: "Book the dentist" })
  await unconfirmedAmount(db, invoice, 0.4)
}

describe("generateBrief lines", () => {
  test("orders overdue, due, changed, then needs-you, each with ledger and source", async () => {
    await seedLedger()
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.lines.map((line) => [line.kind, line.text])).toEqual([
      ["overdue", "Reply to the landlord (Landlord Example): 3 days overdue"],
      ["due", "Pay the estimated tax: due Nov 15"],
      ["changed", "New: Book the dentist"],
      ["needs-you", 'Confirm amount: "CHF 120.00"'],
    ])
    const [overdue, , , needsYou] = items(brief.lines)
    expect(overdue?.ledger.type).toBe("obligation")
    expect(overdue?.source).toMatchObject({
      messageId: "m-old",
      start: 4,
      end: 20,
    })
    expect(needsYou?.ledger.type).toBe("extraction")
    expect(needsYou?.source).toMatchObject({ page: 2, start: 30, end: 40 })
    for (const line of items(brief.lines)) {
      expect(line.ledger.id).not.toBe("")
      expect(line.source.docSha256).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  test("the date nearest today comes first, overdue before upcoming at the same distance, then id", async () => {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    for (const [action, dueAt] of [
      ["Long overdue", "2026-09-01"],
      ["Upcoming", "2026-11-04"],
      ["Just overdue", "2026-10-31"],
      ["Today", "2026-11-02"],
      ["Also just overdue", "2026-10-31"],
    ] as const)
      await putObligation(db, f.entityId, doc, { action, dueAt })
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.lines.map((line) => line.text.split(":")[0])).toEqual([
      "Today",
      "Just overdue",
      "Also just overdue",
      "Upcoming",
      "Long overdue",
    ])
  })

  test("leaves out done obligations, far-off due dates and old undated ones", async () => {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    await putObligation(db, f.entityId, doc, {
      action: "Done",
      dueAt: "2026-10-30",
      status: "done",
    })
    await putObligation(db, f.entityId, doc, {
      action: "Far",
      dueAt: "2027-03-01",
    })
    await putObligation(db, f.entityId, doc, { action: "Old undated" })
    expect((await generateBrief(db, NOW, CONFIG)).lines).toEqual([])
  })

  test("includes an obligation due today and one due on the last day of the horizon", async () => {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    await putObligation(db, f.entityId, doc, {
      action: "Today",
      dueAt: "2026-11-02",
    })
    await putObligation(db, f.entityId, doc, {
      action: "Edge",
      dueAt: "2026-11-16",
    })
    await putObligation(db, f.entityId, doc, {
      action: "Past edge",
      dueAt: "2026-11-17",
    })
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.lines.map((line) => line.text)).toEqual([
      "Today: due today",
      "Edge: due Nov 16",
    ])
  })

  test("a row without a usable source is excluded and counted, never shown", async () => {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    await putObligation(db, f.entityId, doc, {
      action: "Good",
      dueAt: "2026-10-30",
    })
    db.exec("PRAGMA ignore_check_constraints = ON")
    db.prepare(
      `INSERT INTO obligations (entity_id, action, due_at, status, doc_id, source_span)
       VALUES (?, 'Unsourced', '2026-10-31', 'open', ?, '{"start":5}')`
    ).run(f.entityId, doc)
    db.exec("PRAGMA ignore_check_constraints = OFF")
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.lines.map((line) => line.text)).toEqual([
      "Good: 3 days overdue",
    ])
    expect(brief.coverage.skipped).toBe(1)
  })

  test("an unconfirmed field with no usable span is skipped and counted", async () => {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    const id = Number(
      db
        .prepare(
          `INSERT INTO extractions (doc_id, schema, status, fields_json, model, created_at)
           VALUES (?, 'obligations', 'extracted', '{"amount":{"raw":"x"}}', 'm', 't')`
        )
        .run(doc).lastInsertRowid
    )
    db.prepare(
      "INSERT INTO extraction_field_confidence (extraction_id, field, confidence) VALUES (?, 'amount', 0.1)"
    ).run(id)
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.lines).toEqual([])
    expect(brief.coverage.skipped).toBe(1)
  })

  test("a confirmed or confident field is not listed as needs-you", async () => {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    await unconfirmedAmount(db, doc, 0.9)
    const confirmed = await unconfirmedAmount(db, doc, 0.4)
    db.prepare("UPDATE extractions SET confirmed_at = ? WHERE id = ?").run(
      "2026-11-01T00:00:00.000Z",
      confirmed
    )
    expect((await generateBrief(db, NOW, CONFIG)).lines).toEqual([])
  })
})

describe("generateBrief cap", () => {
  async function overdueItems(count: number): Promise<void> {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    for (let day = 1; day <= count; day++)
      await putObligation(db, f.entityId, doc, {
        action: `Item ${day}`,
        dueAt: `2026-10-${String(day).padStart(2, "0")}`,
      })
  }

  test("items beyond maxLines collapse into one linked 'more due soon' line", async () => {
    await overdueItems(5)
    const brief = await generateBrief(db, NOW, { ...CONFIG, maxLines: 3 })
    expect(brief.lines.map((line) => line.text)).toEqual([
      "Item 5: 28 days overdue",
      "Item 4: 29 days overdue",
      "3 more due soon",
    ])
    expect(brief.lines[2]).toMatchObject({
      kind: "more",
      count: 3,
      ledger: { type: "ledger" },
    })
  })

  test("exactly maxLines items are all shown", async () => {
    await overdueItems(3)
    const brief = await generateBrief(db, NOW, { ...CONFIG, maxLines: 3 })
    expect(brief.lines).toHaveLength(3)
    expect(brief.lines.some((line) => line.kind === "more")).toBe(false)
  })

  test("collapsing items that are not all due says only 'more'", async () => {
    await overdueItems(2)
    const doc = putDoc(db, f.entityId, "n", IN_WINDOW)
    await putObligation(db, f.entityId, doc, { action: "New one" })
    const brief = await generateBrief(db, NOW, { ...CONFIG, maxLines: 2 })
    expect(brief.lines.map((line) => line.text)).toEqual([
      "Item 2: 31 days overdue",
      "2 more",
    ])
  })
})

describe("generateBrief coverage", () => {
  test("counts come from queries over the window, and unprocessed documents show 'N of T'", async () => {
    const mailRead = putDoc(db, f.entityId, "m1", IN_WINDOW)
    putDoc(db, f.entityId, "m2", IN_WINDOW)
    const mailEmpty = putDoc(db, f.entityId, "m3", IN_WINDOW)
    const pdfRead = putDoc(db, f.entityId, "p1", IN_WINDOW, "application/pdf")
    putDoc(db, f.entityId, "p2", IN_WINDOW, "application/pdf")
    putDoc(db, f.entityId, "old", BEFORE_WINDOW)
    await markRead(db, mailRead)
    await markRead(db, mailEmpty)
    await markRead(db, pdfRead)
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.coverage).toMatchObject({
      messagesRead: 2,
      messagesTotal: 3,
      documentsRead: 1,
      documentsTotal: 2,
      windowStart: "2026-11-01T12:00:00.000Z",
      windowEnd: "2026-11-02T12:00:00.000Z",
    })
    expect(brief.coverageLine).toBe(
      "Nothing new or due. Looked through 2 of 3 new messages and 1 of 2 documents."
    )
  })

  test("only what extraction handles counts, and a message known by its headers alone counts as not looked through", async () => {
    const mail = putDoc(db, f.entityId, "m1", IN_WINDOW)
    await markRead(db, mail)
    for (const [name, mime] of [
      ["todo", THINGS_MIME],
      ["event", CALENDAR_EVENT_MIME],
      ["text", MESSAGES_MIME],
    ] as const)
      putDoc(db, f.entityId, name, IN_WINDOW, mime)
    expect((await generateBrief(db, NOW, CONFIG)).coverageLine).toBe(
      "Nothing new or due. Looked through 1 new message and 0 documents."
    )

    db.exec("DELETE FROM briefs")
    putDoc(db, f.entityId, "huge", IN_WINDOW, PROTON_SKIPPED_MIME)
    putDoc(db, f.entityId, "nested", IN_WINDOW, UNREAD_MIME)
    expect((await generateBrief(db, NOW, CONFIG)).coverageLine).toBe(
      "Nothing new or due. Looked through 1 of 3 new messages and 0 of 0 documents."
    )
  })

  test("a file that changed twice is one document, and only its last version has to be read", async () => {
    const [, last = ""] = ["first", "last"].map((name) => {
      const sha256 = sha(name)
      db.prepare(
        `INSERT INTO documents (sha256, source, source_ref, mime, entity_id, ingested_at)
         VALUES (?, 'drive', 'file-1', 'text/plain', ?, ?)`
      ).run(sha256, f.entityId, IN_WINDOW)
      return sha256
    })
    db.prepare(
      "INSERT INTO document_heads (source, source_ref, sha256, updated_at) VALUES ('drive', 'file-1', ?, ?)"
    ).run(last, IN_WINDOW)
    await markRead(db, last)
    expect((await generateBrief(db, NOW, CONFIG)).coverage).toMatchObject({
      documentsRead: 1,
      documentsTotal: 1,
    })
  })

  test("a document with an extraction counts once however many rows it has", async () => {
    const doc = putDoc(db, f.entityId, "m1", IN_WINDOW)
    await unconfirmedAmount(db, doc, 0.4)
    await unconfirmedAmount(db, doc, 0.4)
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.coverage.messagesRead).toBe(1)
    expect(brief.coverage.messagesTotal).toBe(1)
  })

  test("when everything was read the line says so since yesterday", async () => {
    await markRead(db, putDoc(db, f.entityId, "m1", IN_WINDOW))
    const doc = putDoc(db, f.entityId, "o", BEFORE_WINDOW)
    await putObligation(db, f.entityId, doc, {
      action: "X",
      dueAt: "2026-10-30",
    })
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.coverageLine).toBe(
      "Looked through 1 new message and 0 documents since yesterday"
    )
  })

  test("coverageLine wording for the empty and partial forms", () => {
    const base = {
      messagesRead: 0,
      messagesTotal: 0,
      documentsRead: 0,
      documentsTotal: 0,
      windowStart: "a",
      windowEnd: "b",
      skipped: 0,
    }
    expect(coverageLine(base, false)).toBe(
      "Nothing new or due. Looked through 0 new messages and 0 documents."
    )
    expect(
      coverageLine(
        {
          ...base,
          messagesRead: 212,
          messagesTotal: 212,
          documentsRead: 6,
          documentsTotal: 6,
        },
        true
      )
    ).toBe("Looked through 212 new messages and 6 documents since yesterday")
    expect(
      coverageLine(
        {
          ...base,
          messagesRead: 10,
          messagesTotal: 12,
          documentsRead: 6,
          documentsTotal: 6,
        },
        true
      )
    ).toBe("Looked through 10 of 12 new messages and 6 of 6 documents")
  })
})

describe("generateBrief storage", () => {
  test("an empty ledger stores a brief with no lines and the coverage line", async () => {
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.lines).toEqual([])
    expect(brief.coverageLine).toBe(
      "Nothing new or due. Looked through 0 new messages and 0 documents."
    )
    expect(getBrief(db, "2026-11-02")).toEqual(brief)
  })

  test("a second run on the same local date returns the stored brief and writes one row", async () => {
    await seedLedger()
    const first = await generateBrief(db, NOW, CONFIG)
    const doc = putDoc(db, f.entityId, "late", "2026-11-02T13:00:00.000Z")
    await putObligation(db, f.entityId, doc, {
      action: "Late arrival",
      dueAt: "2026-10-01",
    })
    const second = await generateBrief(
      db,
      new Date("2026-11-02T15:00:00.000Z"),
      CONFIG
    )
    expect(second).toEqual(first)
    expect(db.prepare("SELECT COUNT(*) AS n FROM briefs").get()?.["n"]).toBe(1)
  })

  test("concurrent runs for one date store one row", async () => {
    await Promise.all([
      generateBrief(db, NOW, CONFIG),
      generateBrief(db, NOW, CONFIG),
    ])
    expect(db.prepare("SELECT COUNT(*) AS n FROM briefs").get()?.["n"]).toBe(1)
  })

  test("the window starts 24 hours back on the first run and at the previous window end after", async () => {
    const first = await generateBrief(db, NOW, CONFIG)
    expect(first.windowStart).toBe("2026-11-01T12:00:00.000Z")
    const next = new Date("2026-11-03T08:00:00.000Z")
    const second = await generateBrief(db, next, CONFIG)
    expect(second.forDate).toBe("2026-11-03")
    expect(second.windowStart).toBe("2026-11-02T12:00:00.000Z")
    expect(second.windowEnd).toBe("2026-11-03T08:00:00.000Z")
  })

  test("a document ingested between two briefs is covered by exactly one window", async () => {
    await generateBrief(db, NOW, CONFIG)
    putDoc(db, f.entityId, "between", "2026-11-02T20:00:00.000Z")
    const second = await generateBrief(
      db,
      new Date("2026-11-03T08:00:00.000Z"),
      CONFIG
    )
    expect(second.coverage.messagesTotal).toBe(1)
    const third = await generateBrief(
      db,
      new Date("2026-11-04T08:00:00.000Z"),
      CONFIG
    )
    expect(third.coverage.messagesTotal).toBe(0)
  })

  test("the date is the local one, not the UTC one", async () => {
    const lateEvening = new Date("2026-11-02T23:30:00.000Z")
    expect((await generateBrief(db, lateEvening, CONFIG)).forDate).toBe(
      "2026-11-03"
    )
  })

  test("getLatestBrief returns the newest date and undefined when none exists", async () => {
    expect(getLatestBrief(db)).toBeUndefined()
    expect(getBrief(db, "2026-11-02")).toBeUndefined()
    await generateBrief(db, NOW, CONFIG)
    await generateBrief(db, new Date("2026-11-03T08:00:00.000Z"), CONFIG)
    expect(getLatestBrief(db)?.forDate).toBe("2026-11-03")
  })

  test("a stored row that no longer parses is reported, not shown", async () => {
    await generateBrief(db, NOW, CONFIG)
    db.prepare('UPDATE briefs SET lines_json = \'[{"text":"x"}]\'').run()
    expect(() => getBrief(db, "2026-11-02")).toThrow("malformed")
    db.prepare(
      "UPDATE briefs SET lines_json = '[]', coverage_json = '{}'"
    ).run()
    expect(() => getBrief(db, "2026-11-02")).toThrow("malformed")
    db.prepare(
      `UPDATE briefs SET coverage_json = '{"windowStart":"a","windowEnd":"b","messagesRead":"1"}'`
    ).run()
    expect(() => getBrief(db, "2026-11-02")).toThrow("malformed")
  })

  test("refuses a configuration that cannot work", async () => {
    await expect(
      generateBrief(db, NOW, { ...CONFIG, maxLines: 0 })
    ).rejects.toThrow(RangeError)
    await expect(
      generateBrief(db, NOW, { ...CONFIG, maxDeferred: 0 })
    ).rejects.toThrow(RangeError)
    await expect(
      generateBrief(db, NOW, { ...CONFIG, dueWithinDays: -1 })
    ).rejects.toThrow(RangeError)
    await expect(
      generateBrief(db, NOW, { ...CONFIG, confirmThreshold: 2 })
    ).rejects.toThrow(RangeError)
    await expect(
      generateBrief(db, NOW, { ...CONFIG, time: "7am" })
    ).rejects.toThrow(RangeError)
    await expect(
      generateBrief(db, NOW, { ...CONFIG, timezone: "Mars/Base" })
    ).rejects.toThrow(RangeError)
  })
})

describe("generateBrief digest detail", () => {
  async function seedDigest(docId: string): Promise<void> {
    await writeDigest(db, {
      key: "k1",
      kind: "document",
      subjectRef: docId,
      promptVersion: "v1",
      modelId: "fake",
      fingerprint: docId,
      lines: [
        {
          text: "The notice opens a 30 day window.",
          cites: [
            {
              docSha256: docId,
              page: 1,
              injectionSuspected: false,
              reasons: [],
            },
          ],
        },
        {
          text: "Second line",
          cites: [{ messageId: "m", injectionSuspected: false, reasons: [] }],
        },
      ],
      coverage: {
        sections: 1,
        linesKept: 2,
        linesDropped: 0,
        splitSegments: 0,
      },
      createdAt: "2026-11-01T00:00:00.000Z",
    })
  }

  test("carries the first cached digest line with its cites", async () => {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    await putObligation(db, f.entityId, doc, {
      action: "Reply",
      dueAt: "2026-10-30",
    })
    await seedDigest(doc)
    const [line] = items((await generateBrief(db, NOW, CONFIG)).lines)
    expect(line?.detail).toEqual({
      text: "The notice opens a 30 day window.",
      cites: [
        { docSha256: doc, page: 1, injectionSuspected: false, reasons: [] },
      ],
    })
    expect(line?.text).toBe("Reply: 3 days overdue")
  })

  test("is omitted, not invented, when no digest is cached", async () => {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    await putObligation(db, f.entityId, doc, {
      action: "Reply",
      dueAt: "2026-10-30",
    })
    const [line] = items((await generateBrief(db, NOW, CONFIG)).lines)
    expect(line).toBeDefined()
    expect(line).not.toHaveProperty("detail")
  })

  test("falls back to the thread digest when the document has none", async () => {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    await putObligation(db, f.entityId, doc, {
      action: "Reply",
      dueAt: "2026-10-30",
      threadId: "thread-1",
    })
    await writeDigest(db, {
      key: "t1",
      kind: "thread",
      subjectRef: "thread-1",
      promptVersion: "v1",
      modelId: "fake",
      fingerprint: "f",
      lines: [
        {
          text: "Thread summary",
          cites: [{ messageId: "m1", injectionSuspected: false, reasons: [] }],
        },
      ],
      coverage: {
        sections: 1,
        linesKept: 1,
        linesDropped: 0,
        splitSegments: 0,
      },
      createdAt: "2026-11-01T00:00:00.000Z",
    })
    const [line] = items((await generateBrief(db, NOW, CONFIG)).lines)
    expect(line?.detail?.text).toBe("Thread summary")
  })
})

describe("scheduleBrief", () => {
  function harness(start: string) {
    let current = new Date(start)
    let tick: () => void = () => undefined
    let stopped = false
    const errors: unknown[] = []
    const scheduler = () =>
      scheduleBrief(db, () => CONFIG, {
        now: () => current,
        setTicker: (fn) => {
          tick = fn
          return () => {
            stopped = true
          }
        },
        onError: (error) => errors.push(error),
      })
    return {
      start: scheduler,
      advance: async (to: string, s: { whenIdle(): Promise<void> }) => {
        current = new Date(to)
        tick()
        await s.whenIdle()
      },
      errors,
      isStopped: () => stopped,
    }
  }
  const count = (): unknown =>
    db.prepare("SELECT COUNT(*) AS n FROM briefs").get()?.["n"]

  test("fires once the local clock passes the configured time and not before", async () => {
    // 05:30 in Zurich.
    const h = harness("2026-11-02T04:30:00.000Z")
    const s = h.start()
    await s.whenIdle()
    expect(count()).toBe(0)
    await h.advance("2026-11-02T05:59:00.000Z", s)
    expect(count()).toBe(0)
    await h.advance("2026-11-02T06:00:00.000Z", s)
    expect(getLatestBrief(db)).toMatchObject({
      forDate: "2026-11-02",
      generatedAt: "2026-11-02T06:00:00.000Z",
    })
    await h.advance("2026-11-02T09:00:00.000Z", s)
    expect(count()).toBe(1)
    await h.advance("2026-11-03T06:00:00.000Z", s)
    expect(count()).toBe(2)
    s.stop()
    expect(h.isStopped()).toBe(true)
  })

  test("catches up at startup when today's brief is missing", async () => {
    const h = harness("2026-11-02T10:00:00.000Z")
    const s = h.start()
    await s.whenIdle()
    expect(getLatestBrief(db)?.forDate).toBe("2026-11-02")
    s.stop()
  })

  test("does not generate at startup when today's brief exists", async () => {
    const stored = await generateBrief(db, NOW, CONFIG)
    const h = harness("2026-11-02T16:00:00.000Z")
    const s = h.start()
    await s.whenIdle()
    expect(getLatestBrief(db)).toEqual(stored)
    s.stop()
  })

  test("reports a failing run and keeps ticking", async () => {
    const errors: unknown[] = []
    let tick: () => void = () => undefined
    let calls = 0
    const s = scheduleBrief(
      db,
      () => {
        calls += 1
        return { ...CONFIG, timezone: "Mars/Base" }
      },
      {
        now: () => NOW,
        setTicker: (fn) => ((tick = fn), () => undefined),
        onError: (e) => errors.push(e),
      }
    )
    await s.whenIdle()
    tick()
    await s.whenIdle()
    expect(calls).toBe(2)
    expect(errors).toHaveLength(2)
    expect(errors[0]).toBeInstanceOf(RangeError)
  })

  test("a tick during a run in flight is dropped", async () => {
    let tick: () => void = () => undefined
    let calls = 0
    let release: () => void = () => undefined
    const s = scheduleBrief(
      db,
      () => {
        calls += 1
        return new Promise((resolve) => {
          release = () => resolve(CONFIG)
        })
      },
      { now: () => NOW, setTicker: (fn) => ((tick = fn), () => undefined) }
    )
    tick()
    expect(calls).toBe(1)
    release()
    await s.whenIdle()
    expect(getLatestBrief(db)?.forDate).toBe("2026-11-02")
  })

  test("reads what is quick to read again right before a brief is made, and not otherwise", async () => {
    let tick: () => void = () => undefined
    const briefs: (string | undefined)[] = []
    const s = scheduleBrief(db, () => CONFIG, {
      now: () => NOW,
      setTicker: (fn) => ((tick = fn), () => undefined),
      beforeBrief: () => {
        briefs.push(getLatestBrief(db)?.forDate)
        return Promise.resolve()
      },
    })
    await s.whenIdle()
    tick()
    await s.whenIdle()
    expect(briefs).toEqual([undefined])
    expect(getLatestBrief(db)?.forDate).toBe("2026-11-02")
  })

  test("uses the real clock and timer by default", async () => {
    const s = scheduleBrief(db, () => ({ ...CONFIG, time: "23:59" }))
    await s.whenIdle()
    s.stop()
    expect(typeof s.stop).toBe("function")
  })
})

describe("scheduleBrief after a start or a wake", () => {
  /** The scheduler on a clock the test moves, with inputs that report as the test says. */
  function held(start: string) {
    let current = new Date(start)
    let tick: () => void = () => undefined
    const state = { ready: false, asked: [] as string[] }
    const s = scheduleBrief(db, () => CONFIG, {
      now: () => current,
      setTicker: (fn) => ((tick = fn), () => undefined),
      inputsReady: (since) => {
        state.asked.push(since.toISOString())
        return Promise.resolve(state.ready)
      },
    })
    return {
      state,
      settled: () => s.whenIdle(),
      at: async (to: string) => {
        current = new Date(to)
        tick()
        await s.whenIdle()
      },
      /** A tick a minute from after `from` through `to`, as a running Mac makes them. */
      run: async (from: string, to: string) => {
        for (
          let t = Date.parse(from) + 60_000;
          t <= Date.parse(to);
          t += 60_000
        ) {
          current = new Date(t)
          tick()
          await s.whenIdle()
        }
      },
    }
  }
  const madeAt = (): string | undefined => getLatestBrief(db)?.generatedAt

  test("a start past the time waits for the inputs, then makes the brief", async () => {
    const h = held("2026-11-02T08:00:00.000Z")
    await h.settled()
    await h.at("2026-11-02T08:01:00.000Z")
    expect(madeAt()).toBeUndefined()
    expect(h.state.asked).toEqual([
      "2026-11-02T08:00:00.000Z",
      "2026-11-02T08:00:00.000Z",
    ])
    h.state.ready = true
    await h.at("2026-11-02T08:02:00.000Z")
    expect(madeAt()).toBe("2026-11-02T08:02:00.000Z")
  })

  test("the brief is made ten minutes after the start when the inputs never catch up", async () => {
    const h = held("2026-11-02T08:00:00.000Z")
    await h.run("2026-11-02T08:00:00.000Z", "2026-11-02T08:09:00.000Z")
    expect(madeAt()).toBeUndefined()
    await h.at("2026-11-02T08:10:00.000Z")
    expect(madeAt()).toBe("2026-11-02T08:10:00.000Z")
  })

  test("a Mac awake since before the time makes it on time, whatever the inputs say", async () => {
    // 06:45 to 07:00 in Zurich.
    const h = held("2026-11-02T05:45:00.000Z")
    await h.run("2026-11-02T05:45:00.000Z", "2026-11-02T06:00:00.000Z")
    expect(madeAt()).toBe("2026-11-02T06:00:00.000Z")
  })

  test("a wake past the time waits for syncs that ended after the sleep", async () => {
    const h = held("2026-11-01T21:00:00.000Z")
    h.state.ready = true
    // The first tick of the day after makes that day's brief; the Mac then sleeps until 08:30.
    await h.run("2026-11-01T21:00:00.000Z", "2026-11-01T21:20:00.000Z")
    h.state.ready = false
    h.state.asked = []
    await h.at("2026-11-02T07:30:00.000Z")
    expect(h.state.asked).toEqual(["2026-11-01T21:23:00.000Z"])
    expect(getLatestBrief(db)?.forDate).toBe("2026-11-01")
    h.state.ready = true
    await h.at("2026-11-02T07:31:00.000Z")
    expect(madeAt()).toBe("2026-11-02T07:31:00.000Z")
  })

  test("a wake during the check starts a new wait", async () => {
    let current = new Date("2026-11-02T08:00:00.000Z")
    let tick: () => void = () => undefined
    const answers: ((ready: boolean) => void)[] = []
    const s = scheduleBrief(db, () => CONFIG, {
      now: () => current,
      setTicker: (fn) => ((tick = fn), () => undefined),
      inputsReady: () => new Promise((resolve) => answers.push(resolve)),
    })
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    current = new Date("2026-11-02T10:00:00.000Z")
    tick()
    answers[0]?.(true)
    await s.whenIdle()
    expect(madeAt()).toBeUndefined()
  })
})

describe("generateBrief changed lines (#481)", () => {
  const setUpdatedAt = (id: number, at: string): void => {
    db.prepare("UPDATE obligations SET updated_at = ? WHERE id = ?").run(at, id)
  }

  test("an obligation whose change time is in the window is listed as updated", async () => {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    const id = await putObligation(db, f.entityId, doc, { action: "Call back" })
    setUpdatedAt(id, IN_WINDOW)
    const lines = (await generateBrief(db, NOW, CONFIG)).lines
    expect(lines.map((line) => [line.kind, line.text])).toEqual([
      ["changed", "Updated: Call back"],
    ])
  })

  test("a source ingested in the window does not make an unchanged obligation changed", async () => {
    const doc = putDoc(db, f.entityId, "d", IN_WINDOW)
    const id = await putObligation(db, f.entityId, doc, { action: "Call back" })
    setUpdatedAt(id, BEFORE_WINDOW)
    expect((await generateBrief(db, NOW, CONFIG)).lines).toEqual([])
  })

  test("a change time outside the window is not listed", async () => {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    const id = await putObligation(db, f.entityId, doc, { action: "Call back" })
    setUpdatedAt(id, "2026-11-02T12:00:00.001Z")
    expect((await generateBrief(db, NOW, CONFIG)).lines).toEqual([])
  })

  test("a reopened obligation shows up as changed", async () => {
    const doc = putDoc(db, f.entityId, "d", BEFORE_WINDOW)
    const id = await putObligation(db, f.entityId, doc, {
      action: "Call back",
      status: "done",
    })
    db.prepare(
      "UPDATE obligations SET status = 'open', updated_at = ? WHERE id = ?"
    ).run(IN_WINDOW, id)
    expect((await generateBrief(db, NOW, CONFIG)).lines).toHaveLength(1)
  })
})

describe("generateBrief deferred lines", () => {
  const FIRED = "2026-11-02T04:00:00.000Z"

  function digestEvent(over: Pick<NewEvent, "ref" | "triggerKey">): string {
    const { id } = emitEvent(db, {
      source: "extraction",
      kind: "new-obligation",
      fireId: "created",
      signals: {},
      receivedAt: FIRED,
      ...over,
    })
    decideEvent(db, id, {
      disposition: "digest",
      reason: "budget",
      decidedAt: FIRED,
    })
    return id
  }

  test("each digest event becomes one line linking its ledger row, on top of maxLines", async () => {
    const doc = putDoc(db, f.entityId, "deferred", IN_WINDOW)
    const obligation = await putObligation(db, f.entityId, doc, {
      action: "Renew the lease",
      party: "Landlord Example",
      dueAt: "2026-12-01",
    })
    const extraction = await unconfirmedAmount(db, doc, 0.4)
    await putObligation(db, f.entityId, doc, {
      action: "Pay rent",
      dueAt: "2026-11-01",
    })
    digestEvent({ ref: `obl:${String(obligation)}`, triggerKey: "t:obl" })
    digestEvent({ ref: `ext:${String(extraction)}`, triggerKey: "t:ext" })
    const brief = await generateBrief(db, NOW, { ...CONFIG, maxLines: 1 })
    // Equal scores tie on a random event id, so compare in a fixed order.
    const deferred = brief.lines
      .filter((line) => line.kind === "deferred")
      .sort((a, b) => (a.ledger.type < b.ledger.type ? -1 : 1))
    expect(deferred).toEqual([
      {
        kind: "deferred",
        text: 'Confirm amount: "CHF 120.00"',
        ledger: { type: "extraction", id: String(extraction) },
      },
      {
        kind: "deferred",
        text: "Renew the lease (Landlord Example), due Dec 1",
        ledger: { type: "obligation", id: String(obligation) },
      },
    ])
    // The ledger items still fill maxLines on their own; the deferred lines are extra.
    expect(brief.lines).toHaveLength(1 + 2)
    expect(JSON.stringify(deferred)).not.toMatch(/\bmore\b|digest/i)
  })

  test("the next brief leaves out events the previous one listed, and the stored brief round-trips", async () => {
    const doc = putDoc(db, f.entityId, "once", BEFORE_WINDOW)
    const obligation = await putObligation(db, f.entityId, doc, {
      action: "Send the form",
      dueAt: "2027-03-01",
    })
    digestEvent({ ref: `obl:${String(obligation)}`, triggerKey: "t:once" })
    const first = await generateBrief(db, NOW, CONFIG)
    expect(first.lines.some((line) => line.kind === "deferred")).toBe(true)
    expect(getBrief(db, "2026-11-02")?.lines).toEqual(first.lines)
    const tomorrow = new Date(NOW.getTime() + 24 * 60 * 60 * 1000)
    const second = await generateBrief(db, tomorrow, CONFIG)
    expect(second.lines.some((line) => line.kind === "deferred")).toBe(false)
    const marked = db
      .prepare("SELECT shown_in_brief_at FROM events WHERE trigger_key = ?")
      .get("t:once")
    expect(marked?.["shown_in_brief_at"]).toBe(NOW.toISOString())
  })

  test("two events for one ref give one line; an event whose row is gone is counted as skipped and not repeated", async () => {
    const doc = putDoc(db, f.entityId, "dup", BEFORE_WINDOW)
    const obligation = await putObligation(db, f.entityId, doc, {
      action: "Call the plumber",
      dueAt: "2027-03-01",
    })
    digestEvent({ ref: `obl:${String(obligation)}`, triggerKey: "t:a" })
    digestEvent({ ref: `obl:${String(obligation)}`, triggerKey: "t:b" })
    digestEvent({ ref: "obl:99999", triggerKey: "t:gone" })
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.lines.filter((line) => line.kind === "deferred")).toHaveLength(
      1
    )
    expect(brief.coverage.skipped).toBe(1)
    const unshown = db
      .prepare(
        "SELECT COUNT(*) AS n FROM events WHERE disposition = 'digest' AND shown_in_brief_at IS NULL"
      )
      .get()
    expect(unshown?.["n"]).toBe(0)
  })

  async function deferredObligation(
    action: string,
    over: { dueAt?: string; status?: "done" } = {}
  ): Promise<number> {
    const doc = putDoc(db, f.entityId, action, BEFORE_WINDOW)
    const id = await putObligation(db, f.entityId, doc, {
      action,
      dueAt: "2027-03-01",
      ...over,
    })
    digestEvent({ ref: `obl:${String(id)}`, triggerKey: `t:${action}` })
    return id
  }

  test("the list stops at maxDeferred: highest score, then newest mail, and a line counting the rest", async () => {
    for (let n = 1; n <= 6; n++) await deferredObligation(`Item ${n}`)
    db.prepare(
      `UPDATE events SET score = CASE trigger_key WHEN 't:Item 1' THEN 0.9 ELSE 0.1 END`
    ).run()
    const at = db.prepare(
      `INSERT INTO document_text (sha256, occurred_at, body)
       SELECT doc_id, ?, 'b' FROM obligations WHERE action = ?`
    )
    for (let n = 1; n <= 6; n++)
      at.run(`2026-10-0${String(n)}T09:00:00.000Z`, `Item ${n}`)
    const brief = await generateBrief(db, NOW, { ...CONFIG, maxDeferred: 3 })
    expect(brief.lines.map((line) => line.text)).toEqual([
      "Item 1, due Mar 1, 2027",
      "Item 6, due Mar 1, 2027",
      "4 more",
    ])
    expect(brief.lines[2]).toMatchObject({
      kind: "more",
      text: "4 more",
      count: 4,
      ledger: { type: "ledger" },
      deferred: true,
    })
    // All six are spent: none comes back tomorrow.
    const tomorrow = new Date(NOW.getTime() + 24 * 60 * 60 * 1000)
    const second = await generateBrief(db, tomorrow, CONFIG)
    expect(second.lines).toEqual([])
    expect(getBrief(db, "2026-11-02")?.lines).toEqual(brief.lines)
  })

  test("a row the brief already shows is not listed again under deferred", async () => {
    await deferredObligation("Pay rent", { dueAt: "2026-11-01" })
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.lines.map((line) => [line.kind, line.text])).toEqual([
      ["overdue", "Pay rent: 1 day overdue"],
    ])
  })

  test("a closed obligation or a confirmed field is neither listed nor counted as skipped", async () => {
    await deferredObligation("Closed", { status: "done" })
    const doc = putDoc(db, f.entityId, "confirmed", BEFORE_WINDOW)
    const extraction = await unconfirmedAmount(db, doc, 0.4)
    db.prepare("UPDATE extractions SET confirmed_at = ? WHERE id = ?").run(
      FIRED,
      extraction
    )
    digestEvent({ ref: `ext:${String(extraction)}`, triggerKey: "t:conf" })
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.lines).toEqual([])
    expect(brief.coverage.skipped).toBe(0)
  })

  test("an event decided to the ledger or a card is not listed", async () => {
    const doc = putDoc(db, f.entityId, "card", IN_WINDOW)
    const obligation = await putObligation(db, f.entityId, doc, {
      action: "Pay the fee",
    })
    const { id } = emitEvent(db, {
      source: "extraction",
      kind: "new-obligation",
      triggerKey: "t:card",
      fireId: "created",
      ref: `obl:${String(obligation)}`,
      signals: {},
      receivedAt: FIRED,
    })
    decideEvent(db, id, { disposition: "card", decidedAt: FIRED })
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.lines.some((line) => line.kind === "deferred")).toBe(false)
  })
})

describe("generateBrief readable lines (#1412)", () => {
  const OWNER = "owner@example.invalid"

  /** Mail from `name` (or to them, for `waiting`), and the open reply it left. */
  async function replyRow(
    id: string,
    over: {
      name?: string
      address: string
      title: string
      sent: string
      direction?: "owed" | "waiting"
    }
  ): Promise<number> {
    const direction = over.direction ?? "owed"
    const them = direction === "owed" ? "from" : "to"
    const us = direction === "owed" ? "to" : "from"
    const [docId = ""] = addDocs(db, [
      testDoc(id, {
        entityId: f.entityId,
        title: over.title,
        occurredAt: over.sent,
        names: [
          { role: them, name: over.name ?? over.address },
          { role: us, name: "Owner Name" },
        ],
        addresses: [
          { role: them, address: over.address },
          { role: us, address: OWNER },
        ],
      }),
    ])
    return await putObligation(db, f.entityId, docId, {
      action: `Reply to ${over.address}`,
      party: over.address,
      direction,
      // obligations/replies.ts stores the day, one day after the mail for a direct question.
      dueAt: new Date(Date.parse(over.sent) + 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10),
    })
  }

  test("an obligation due soon is the first line, above any number of old replies", async () => {
    for (let n = 1; n <= 12; n++)
      await replyRow(`old-${n}`, {
        address: `news-${n}@example.invalid`,
        title: `Offer ${n}`,
        sent: `2026-09-${String(n).padStart(2, "0")}T09:00:00.000Z`,
      })
    const doc = putDoc(db, f.entityId, "vat", BEFORE_WINDOW)
    await putObligation(db, f.entityId, doc, {
      action: "File the VAT return",
      party: "Tax Office Example",
      dueAt: "2026-11-09",
    })
    const brief = await generateBrief(db, NOW, { ...CONFIG, maxLines: 4 })
    expect(brief.lines.map((line) => line.text)).toEqual([
      "File the VAT return (Tax Office Example): due Nov 9",
      "Reply to news-12@example.invalid: Offer 12, waiting 51 days",
      "Reply to news-11@example.invalid: Offer 11, waiting 52 days",
      "10 more replies",
    ])
    expect(brief.lines[3]).toMatchObject({
      count: 10,
      ledger: { type: "replies" },
    })
  })

  test("each line names its party once, by display name when the mail has one, with no ISO date", async () => {
    await replyRow("venue", {
      name: "Avery Quinn",
      address: "avery@example.invalid",
      title: "Venue options",
      sent: "2026-10-30T09:00:00.000Z",
    })
    await replyRow("quote", {
      name: "Blair Stone",
      address: "blair@example.invalid",
      title: "Roof quote",
      sent: "2026-10-28T09:00:00.000Z",
      direction: "waiting",
    })
    await replyRow("today", {
      address: "sam@example.invalid",
      title: "Invoice",
      sent: "2026-11-02T08:00:00.000Z",
    })
    const [named = ""] = addDocs(db, [
      testDoc("deposit", {
        entityId: f.entityId,
        names: [{ role: "from", name: "Casey Reed" }],
        addresses: [{ role: "from", address: "casey@example.invalid" }],
      }),
    ])
    await putObligation(db, f.entityId, named, {
      action: "Pay the deposit",
      party: "casey@example.invalid",
      dueAt: "2026-11-14",
    })
    const brief = await generateBrief(db, NOW, CONFIG)
    expect(brief.lines.map((line) => line.text)).toEqual([
      "Pay the deposit (Casey Reed): due Nov 14",
      "Reply to sam@example.invalid: Invoice, since today",
      "Reply to Avery Quinn: Venue options, waiting 3 days",
      "Waiting on Blair Stone: Roof quote, for 5 days",
    ])
    expect(items(brief.lines).map((line) => line.reply === true)).toEqual([
      false,
      true,
      true,
      true,
    ])
  })

  test("a brief stored before this format still reads as it was written", async () => {
    await generateBrief(db, NOW, CONFIG)
    const old = [
      {
        text: "Reply to avery@example.invalid (avery@example.invalid): 3 days overdue",
        kind: "overdue",
        ledger: { type: "obligation", id: "1" },
        source: { docSha256: "a".repeat(64), start: 0, end: 4 },
      },
      {
        text: "4 more due soon",
        kind: "more",
        count: 4,
        ledger: { type: "ledger" },
      },
      {
        text: "Send the form, due 2026-12-01",
        kind: "deferred",
        ledger: { type: "obligation", id: "2" },
      },
    ]
    db.prepare("UPDATE briefs SET lines_json = ?").run(JSON.stringify(old))
    expect(getBrief(db, "2026-11-02")?.lines).toEqual(old)
  })
})
