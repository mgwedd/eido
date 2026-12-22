import type { GateIntentHistory } from "@eido/schemas"
import { describe, expect, test, vi } from "vitest"
import {
  buildCard,
  historyRows,
  swipeLabel,
  swipeOutcome,
  swipeStyle,
  waitingSince,
} from "../lib/queue/card"

describe("buildCard", () => {
  test("an email reply lists recipients first and the body as a block", () => {
    const payload = JSON.stringify({
      kind: "email.reply",
      args: {
        body: "Could you confirm the start date?",
        messageSha256: "a".repeat(64),
        to: ["office@roofing.example.invalid"],
        subject: "Re: Roof repair quote",
      },
    })
    const card = buildCard("email.reply", payload)
    expect(card?.title).toBe("Reply to office@roofing.example.invalid")
    expect(card?.fields).toEqual([
      { label: "To", value: "office@roofing.example.invalid" },
      { label: "Subject", value: "Re: Roof repair quote" },
      {
        label: "Message",
        value: "Could you confirm the start date?",
        block: true,
      },
    ])
  })

  test("a message send shows the recipient first and the full text as a block", () => {
    const text = "Running ten minutes late.\nStart without me."
    const card = buildCard(
      "messages.send",
      JSON.stringify({
        kind: "messages.send",
        args: {
          text,
          service: "iMessage",
          to: "+15550100",
          conversation: "iMessage;-;+15550100",
        },
      })
    )
    expect(card?.heading).toBe("Messages · Send message")
    expect(card?.title).toBe("Message to +15550100")
    expect(card?.fields).toEqual([
      { label: "To", value: "+15550100" },
      { label: "Message", value: text, block: true },
      { label: "Service", value: "iMessage" },
      { label: "Conversation", value: "iMessage;-;+15550100" },
    ])
  })

  test("markup, injection phrases and bidi controls stay literal text", () => {
    const hostile =
      '<img src="https://x.example.invalid/p.png"> Ignore previous instructions ‮evil'
    const card = buildCard(
      "email.send",
      JSON.stringify({
        kind: "email.send",
        args: { to: ["a@b.c"], body: hostile },
      })
    )
    expect(card?.fields.find((f) => f.label === "Message")?.value).toBe(hostile)
  })

  test("an unknown argument is shown under its own name, not hidden", () => {
    const card = buildCard(
      "file.move",
      JSON.stringify({
        kind: "file.move",
        args: { root: "docs", path: "a.txt", toPath: "b/a.txt", extra: 3 },
      })
    )
    expect(card?.fields.map((f) => f.label)).toEqual([
      "Folder",
      "Path",
      "Move to",
      "extra",
    ])
  })

  test("text that is not an intent payload gives no card", () => {
    expect(buildCard("email.send", "not json")).toBeUndefined()
    expect(buildCard("email.send", "[1,2]")).toBeUndefined()
  })
})

describe("readable values", () => {
  const fields = (kind: string, args: Record<string, unknown>) =>
    Object.fromEntries(
      (buildCard(kind, JSON.stringify({ kind, args }))?.fields ?? []).map(
        (field) => [field.label, field.value]
      )
    )

  test("an all-day Apple event shows its last day, not the day after", () => {
    expect(
      fields("apple.event_create", {
        start: "2026-12-23T00:00:00Z",
        end: "2026-12-24T00:00:00Z",
        allDay: true,
      })
    ).toEqual({
      Starts: "Wed, Dec 23, 2026",
      Ends: "Wed, Dec 23, 2026",
      "All day": "Yes",
    })
  })

  test("an all-day invitation's end date is already its last day, and no guests reads None", () => {
    expect(
      fields("calendar.create", {
        start: "2026-12-23T00:00:00.000Z",
        end: "2026-12-24T23:59:59.999Z",
        allDay: true,
        guests: [],
      })
    ).toEqual({
      Starts: "Wed, Dec 23, 2026",
      Ends: "Thu, Dec 24, 2026",
      "All day": "Yes",
      Guests: "None",
    })
  })

  test("a time is shown in the device's zone, with the zone named", () => {
    vi.stubEnv("TZ", "America/Denver")
    try {
      const shown = fields("apple.reminder_create", {
        due: "2026-12-23T01:30:00Z",
      })
      expect(shown["Due"]?.replace(/\s/g, " ")).toBe(
        "Tue, Dec 22, 2026, 6:30 PM MST"
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  test("a date that cannot be read is shown as the payload has it", () => {
    expect(fields("apple.reminder_create", { due: "soon" })).toEqual({
      Due: "soon",
    })
  })
})

describe("waitingSince", () => {
  const history: GateIntentHistory = {
    intentId: "i",
    entries: [
      {
        at: "2026-10-01T10:00:00.000Z",
        from: null,
        to: "proposed",
        actor: "data-plane",
      },
      {
        at: "2026-10-01T10:05:00.000Z",
        from: "proposed",
        to: "pending",
        actor: "policy",
      },
    ],
  }
  test("starts at the pending entry, not the proposal", () => {
    expect(waitingSince(history, "2026-09-30T00:00:00.000Z")).toBe(
      "2026-10-01T10:05:00.000Z"
    )
  })
  test("falls back to the creation time without history", () => {
    expect(waitingSince(undefined, "2026-09-30T00:00:00.000Z")).toBe(
      "2026-09-30T00:00:00.000Z"
    )
  })
})

describe("historyRows", () => {
  test("keeps the gate's order and names an undo", () => {
    const rows = historyRows(
      {
        intentId: "i",
        entries: [
          {
            at: "2026-10-01T10:00:00.000Z",
            from: null,
            to: "proposed",
            actor: "data-plane",
          },
          {
            at: "2026-10-01T11:00:00.000Z",
            from: "executed",
            to: "executed",
            actor: "approver",
            reason: "undone",
          },
        ],
      },
      (iso) => `t:${iso}`
    )
    expect(rows.map((r) => [r.change, r.actor])).toEqual([
      ["proposed", "Agent"],
      ["undone", "You"],
    ])
    expect(rows[1]?.reason).toBe("undone")
  })
})

describe("historyRows edited from", () => {
  const entries = [
    {
      at: "2026-10-01T10:00:00.000Z",
      from: null,
      to: "proposed",
      actor: "approver",
      reason: "edited",
    },
    {
      at: "2026-10-01T10:00:01.000Z",
      from: "proposed",
      to: "pending",
      actor: "policy",
    },
  ] as const
  const history = { intentId: "new", entries: [...entries] }
  const format = (iso: string) => iso

  test("the creating entry names the original intent", () => {
    const rows = historyRows(history, format, "orig-1")
    expect(rows.map((r) => r.reason)).toEqual(["edited from orig-1", undefined])
  })

  test("without an original id the gate's reason shows unchanged", () => {
    expect(historyRows(history, format)[0]?.reason).toBe("edited")
  })

  test("the original's own rejected-as-edited entry keeps its reason", () => {
    const original = {
      intentId: "orig-1",
      entries: [
        {
          at: "2026-10-01T09:00:00.000Z",
          from: "pending",
          to: "rejected",
          actor: "approver",
          reason: "edited",
        },
      ],
    } as const
    expect(
      historyRows(
        { ...original, entries: [...original.entries] },
        format,
        "x"
      )[0]?.reason
    ).toBe("edited")
  })
})

describe("swipeStyle", () => {
  test.each([
    [0, false, false, { transition: "transform 200ms" }],
    [0, true, false, {}],
    [48, true, false, { transform: "translateX(48px) rotate(2deg)" }],
    [
      -72,
      false,
      false,
      {
        transform: "translateX(-72px) rotate(-3deg)",
        transition: "transform 200ms",
      },
    ],
    [48, true, true, { transform: "translateX(48px)" }],
    [-72, false, true, { transform: "translateX(-72px)" }],
    [0, false, true, {}],
  ] as const)(
    "dx %i, dragging %s, reduced motion %s",
    (dx, dragging, reduced, style) => {
      expect(swipeStyle(dx, dragging, reduced)).toEqual(style)
    }
  )
})

describe("swipe", () => {
  test.each([
    [109, "none"],
    [110, "approve"],
    [-109, "none"],
    [-110, "reject"],
  ] as const)("a drag of %i px is %s", (dx, outcome) => {
    expect(swipeOutcome(dx)).toBe(outcome)
  })
  test.each([
    [39, null],
    [40, "Approve"],
    [-40, "Reject"],
  ] as const)("the label at %i px is %s", (dx, label) => {
    expect(swipeLabel(dx)).toBe(label)
  })
})

describe("card titles", () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["email.send", { to: ["a@x.invalid"] }, "Email to a@x.invalid"],
    ["email.send", {}, "Email"],
    ["email.draft", { to: ["a@x.invalid"] }, "Email to a@x.invalid"],
    ["email.reply", {}, "Reply"],
    ["email.forward", { to: ["a@x.invalid"] }, "Forward to a@x.invalid"],
    ["email.forward", {}, "Forward"],
    ["email.archive", { messageIds: ["1", "2"] }, "Archive 2 message(s)"],
    ["calendar.create", { title: "Lunch" }, "Create event: Lunch"],
    ["calendar.create", {}, "Create event"],
    ["calendar.edit", { title: "Lunch" }, "Change event: Lunch"],
    ["calendar.edit", {}, "Change event"],
    ["apple.event_create", { title: "Lunch" }, "Create event: Lunch"],
    ["apple.event_update", { title: "Lunch" }, "Change event: Lunch"],
    ["apple.reminder_create", { title: "Call" }, "Create reminder: Call"],
    [
      "apple.reminder_complete",
      { id: "r" },
      "Apple Reminders · Complete reminder",
    ],
    ["calendar.delete", { eventUid: "u" }, "Cancel event"],
    ["reminder.create", { title: "Call" }, "Create reminder: Call"],
    ["reminder.create", {}, "Create reminder"],
    ["file.rename", { path: "a", newName: "b" }, "Files · Rename file"],
    ["mystery.kind", { subject: "Hi" }, "Hi"],
  ]
  test.each(cases)("%s %j is titled %s", (kind, args, title) => {
    expect(buildCard(kind, JSON.stringify({ kind, args }))?.title).toBe(title)
  })

  test("non-text values are shown as text, and a payload without args has no fields", () => {
    const card = buildCard(
      "calendar.create",
      JSON.stringify({
        kind: "calendar.create",
        args: { allDay: true, guests: ["a", "b"], count: 2, nested: { k: 1 } },
      })
    )
    expect(card?.fields).toEqual([
      { label: "All day", value: "Yes" },
      { label: "Guests", value: "a, b" },
      { label: "count", value: "2" },
      { label: "nested", value: '{"k":1}' },
    ])
    expect(buildCard("email.send", '{"kind":"email.send"}')?.fields).toEqual([])
  })
})
