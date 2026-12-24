import { describe, expect, test } from "vitest"
import { validateIntent } from "@eido/schemas"
import { fixture, putDoc, putObligation } from "../brief/brief.test-support"
import { THINGS_MIME } from "../connectors/things/sync"
import { fakeGate } from "../propose/propose.test-support"
import { createCardBuilders } from "./cards"
import { scanLedgerEvents } from "./scan"
import { triageTick } from "./tick"
import { CONFIG, NOW } from "./triage.test-support"

// Vitest's asymmetric matchers return any; nested expected values remain unknown.
const containing = (value: Record<string, unknown>): unknown =>
  expect.objectContaining(value)
const calendar = () => Promise.resolve("cal-home")

describe("ledger due-date cards", () => {
  test("scan and tick propose schema-valid all-day events from the ledger", async () => {
    const { db, entityId } = await fixture()
    try {
      const doc = putDoc(db, entityId, "due-source", NOW.toISOString())
      await putObligation(db, entityId, doc, {
        action: "Submit the property report",
        dueAt: "2026-11-02",
      })
      await putObligation(db, entityId, doc, {
        action: "Renew the inspection",
        dueAt: "2026-11-05",
      })
      const gate = fakeGate()
      await scanLedgerEvents(db, NOW, CONFIG)
      await triageTick(
        { db, gate, cards: createCardBuilders(db, NOW, CONFIG, calendar) },
        NOW,
        CONFIG
      )

      expect(
        gate.proposals.map(({ intent, origin }) => ({ intent, origin }))
      ).toEqual([
        {
          origin: "proactive",
          intent: {
            kind: "apple.event_create",
            args: {
              calendarId: "cal-home",
              title: "Submit the property report",
              start: "2026-11-02T00:00:00Z",
              end: "2026-11-03T00:00:00Z",
              allDay: true,
            },
          },
        },
        {
          origin: "proactive",
          intent: {
            kind: "apple.event_create",
            args: {
              calendarId: "cal-home",
              title: "Renew the inspection",
              start: "2026-11-05T00:00:00Z",
              end: "2026-11-06T00:00:00Z",
              allDay: true,
            },
          },
        },
      ])
      for (const { intent } of gate.proposals)
        expect(validateIntent(intent).ok).toBe(true)
    } finally {
      db.close()
    }
  })

  test("crossing from due-soon to due-today never proposes a second reminder", async () => {
    const { db, entityId } = await fixture()
    try {
      const doc = putDoc(db, entityId, "dedup-source", NOW.toISOString())
      await putObligation(db, entityId, doc, {
        action: "Send the quarterly report",
        dueAt: "2026-11-05",
      })
      const gate = fakeGate()
      for (const now of [NOW, new Date("2026-11-05T12:00:00.000Z")]) {
        await scanLedgerEvents(db, now, CONFIG)
        await triageTick(
          { db, gate, cards: createCardBuilders(db, now, CONFIG, calendar) },
          now,
          CONFIG
        )
      }
      expect(gate.proposals).toHaveLength(1)
      expect(gate.proposals[0]?.intent).toMatchObject({
        kind: "apple.event_create",
        args: { title: "Send the quarterly report" },
      })
    } finally {
      db.close()
    }
  })

  test.each([
    ["America/Denver", "2026-11-01T05:30:00.000Z", "2026-10-31", "2026-11-01"],
    ["Europe/Zurich", "2026-03-28T23:30:00.000Z", "2026-03-29", "2026-03-30"],
    [
      "Pacific/Kiritimati",
      "2026-11-01T12:30:00.000Z",
      "2026-11-02",
      "2026-11-03",
    ],
  ])(
    "uses the local due date in %s and ends the day after",
    async (timezone, instant, dueAt, dayAfter) => {
      const { db, entityId } = await fixture()
      try {
        const now = new Date(instant)
        const cfg = { ...CONFIG, timezone }
        const doc = putDoc(db, entityId, "local-date-source", instant)
        await putObligation(db, entityId, doc, {
          action: "Renew the permit",
          dueAt,
        })
        const gate = fakeGate()
        await scanLedgerEvents(db, now, cfg)
        await triageTick(
          { db, gate, cards: createCardBuilders(db, now, cfg, calendar) },
          now,
          cfg
        )
        expect(gate.proposals).toEqual([
          expect.objectContaining({
            origin: "proactive",
            intent: containing({
              kind: "apple.event_create",
              args: containing({
                start: `${dueAt}T00:00:00Z`,
                end: `${dayAfter}T00:00:00Z`,
                allDay: true,
              }),
            }),
          }),
        ])
      } finally {
        db.close()
      }
    }
  )

  test.each(["closed", "moved", "past"] as const)(
    "a queued due event that is now %s produces no stale reminder",
    async (change) => {
      const { db, entityId } = await fixture()
      try {
        const doc = putDoc(db, entityId, "changed-source", NOW.toISOString())
        const id = await putObligation(db, entityId, doc, {
          action: "Check the insurance",
          dueAt: "2026-11-02",
        })
        await scanLedgerEvents(db, NOW, CONFIG)
        if (change === "closed")
          db.prepare("UPDATE obligations SET status = 'done' WHERE id = ?").run(
            id
          )
        if (change === "moved")
          db.prepare(
            "UPDATE obligations SET due_at = '2026-11-12' WHERE id = ?"
          ).run(id)
        const now =
          change === "past" ? new Date("2026-11-03T12:00:00.000Z") : NOW
        const gate = fakeGate()
        await triageTick(
          { db, gate, cards: createCardBuilders(db, now, CONFIG, calendar) },
          now,
          CONFIG
        )
        expect(gate.proposals).toEqual([])
      } finally {
        db.close()
      }
    }
  )

  test("a dated Things to-do proposes no calendar event, before or after an edit, and reaches the digest", async () => {
    const { db, entityId } = await fixture()
    try {
      const gate = fakeGate()
      for (const version of ["a".repeat(64), "b".repeat(64)]) {
        db.prepare(
          `INSERT INTO documents (sha256, source, source_ref, mime, entity_id, ingested_at)
           VALUES (?, 'things', 'things:///show?id=t-1', ?, ?, ?)`
        ).run(version, THINGS_MIME, entityId, NOW.toISOString())
        await putObligation(db, entityId, version, {
          action: "Renew the permit",
          dueAt: "2026-11-02",
        })
        await scanLedgerEvents(db, NOW, CONFIG)
        await triageTick(
          { db, gate, cards: createCardBuilders(db, NOW, CONFIG, calendar) },
          NOW,
          CONFIG
        )
      }
      expect(gate.proposals).toEqual([])
      expect(db.prepare("SELECT disposition FROM events").all()).toEqual([
        { disposition: "digest" },
        { disposition: "digest" },
      ])
    } finally {
      db.close()
    }
  })

  test("names the document the date came from", async () => {
    const { db, entityId } = await fixture()
    try {
      const doc = putDoc(db, entityId, "titled-source", NOW.toISOString())
      db.prepare(
        "INSERT INTO document_text (sha256, title, body) VALUES (?, 'Permit renewal', 'x')"
      ).run(doc)
      await putObligation(db, entityId, doc, {
        action: "Renew the permit",
        dueAt: "2026-11-02",
      })
      const gate = fakeGate()
      await scanLedgerEvents(db, NOW, CONFIG)
      await triageTick(
        { db, gate, cards: createCardBuilders(db, NOW, CONFIG, calendar) },
        NOW,
        CONFIG
      )
      expect(gate.proposals[0]?.intent).toMatchObject({
        args: { notes: "From: Permit renewal" },
      })
    } finally {
      db.close()
    }
  })

  test("with no calendar to write to, the date reaches the digest instead of a card", async () => {
    const { db, entityId } = await fixture()
    try {
      const doc = putDoc(db, entityId, "no-calendar", NOW.toISOString())
      await putObligation(db, entityId, doc, {
        action: "Renew the permit",
        dueAt: "2026-11-02",
      })
      const gate = fakeGate()
      await scanLedgerEvents(db, NOW, CONFIG)
      await triageTick(
        {
          db,
          gate,
          cards: createCardBuilders(db, NOW, CONFIG, () =>
            Promise.resolve(undefined)
          ),
        },
        NOW,
        CONFIG
      )
      expect(gate.proposals).toEqual([])
      expect(db.prepare("SELECT disposition FROM events").all()).toEqual([
        { disposition: "digest" },
      ])
    } finally {
      db.close()
    }
  })
})
