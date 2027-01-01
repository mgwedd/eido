import { describe, expect, test, vi } from "vitest"
import { buildCard, swipeOutcome, swipeStyle } from "../lib/queue/card"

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
      {
        label: "To",
        value: "office@roofing.example.invalid",
        items: ["office@roofing.example.invalid"],
      },
      { label: "Subject", value: "Re: Roof repair quote" },
      {
        label: "Message",
        value: "Could you confirm the start date?",
        block: true,
      },
    ])
  })

  test.each(["gmail", "proton-mail"])(
    "invariant: an email from %s shows the exact subject and text that are signed",
    (connector) => {
      const subject = `Re: 50% =C3=A9 & <b> ${"and what is left to do ".repeat(6)}`
      const body = `<b>Not</b> markup &amp; not =20\n\n  Caf\u00e9.\n${"x".repeat(5_000)}\n.\nEnd`
      const to = ["ada@example.invalid"]
      const payload = JSON.stringify({
        kind: "email.send",
        connector,
        args: { to, subject, body },
      })
      expect(buildCard("email.send", payload)?.fields).toEqual(
        expect.arrayContaining([
          { label: "Subject", value: subject },
          { label: "Message", value: body, block: true },
        ])
      )
    }
  )

  const account = (kind: string, top: Record<string, unknown>) =>
    buildCard(kind, JSON.stringify({ kind, args: { subject: "Hi" }, ...top }))
      ?.fields[0]

  test.each(["email.send", "email.draft", "email.reply", "email.forward"])(
    "%s says which account it is from",
    (kind) => {
      expect(
        account(kind, { connector: "gmail", from: "owner@example.invalid" })
      ).toEqual({ label: "From", value: "owner@example.invalid (Gmail)" })
      expect(
        account(kind, {
          connector: "proton-mail",
          from: "owner@proton.example.invalid",
        })
      ).toEqual({
        label: "From",
        value: "owner@proton.example.invalid (Proton Mail)",
      })
      expect(account(kind, { connector: "proton-mail" })).toEqual({
        label: "From",
        value: "Proton Mail",
      })
      expect(account(kind, {})?.label).toBe("Subject")
    }
  )

  test("an address or connector the app does not know is still shown", () => {
    expect(
      account("email.send", { connector: "other-mail", from: "x" })?.value
    ).toBe("x (other-mail)")
    expect(account("messages.send", { from: "+15550100" })).toEqual({
      label: "From",
      value: "+15550100",
    })
    expect(account("email.archive", { connector: "gmail" })).toEqual({
      label: "Account",
      value: "Gmail",
    })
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
    expect(card?.title).toBe("Text to +15550100")
    expect(card?.fields).toEqual([
      { label: "To", value: "+15550100" },
      { label: "Message", value: text, block: true },
      { label: "Service", value: "iMessage" },
    ])
  })

  test.each([
    ["SMS;-;+15550100", "another service"],
    ["iMessage;-;+15550199", "another number"],
    ["iMessage;+;chat7", "a group"],
  ])(
    "a text's conversation id is shown when it says more: %s",
    (conversation) => {
      expect(
        text({ to: "+15550100", service: "iMessage", text: "Hi", conversation })
          ?.fields
      ).toContainEqual({ label: "Conversation", value: conversation })
    }
  )

  const text = (args: Record<string, unknown>) =>
    buildCard("messages.send", JSON.stringify({ kind: "messages.send", args }))

  test("a text names its recipient with the handle beside the name, never the name alone", () => {
    const card = text({
      conversation: "any;-;+15555550101",
      to: "+15555550101",
      service: "iMessage",
      text: "On my way.",
      name: "Sam Rivera",
    })
    expect(card?.title).toBe("Text to \u2068Sam Rivera\u2069 (+15555550101)")
    expect(card?.fields[0]).toEqual({
      label: "To",
      value: "+15555550101",
      name: "Sam Rivera",
    })
    expect(card?.fields.map((f) => f.label)).toEqual([
      "To",
      "Service",
      "Message",
    ])
  })

  // Adlam is written right to left as well, and stands outside the ranges of Hebrew and Arabic.
  test.each(["דנה", "\u{1e900}\u{1e901}"])(
    "a right-to-left name cannot move the number after it: %s",
    (name) => {
      expect(text({ to: "+15555550101", name })?.title).toBe(
        `Text to \u2068${name}\u2069 (+15555550101)`
      )
    }
  )

  test("a name without a handle, or on another kind, stays an argument of its own", () => {
    expect(text({ name: "Sam Rivera" })?.title).toBe("Text")
    expect(text({ name: "Sam Rivera" })?.fields).toEqual([
      { label: "name", value: "Sam Rivera" },
    ])
    expect(
      buildCard(
        "email.send",
        JSON.stringify({
          kind: "email.send",
          args: { to: ["a@example.invalid"], name: "Sam Rivera" },
        })
      )?.title
    ).toBe("Email to a@example.invalid")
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
      "Now",
      "Becomes",
      "In",
      "extra",
    ])
  })

  test("what stands beside the arguments is shown too, under its own name", () => {
    const fields = buildCard(
      "email.archive",
      JSON.stringify({
        kind: "email.archive",
        sensitivity: "sensitive",
        recipientDomains: "none",
        priority: 2,
        args: { messageIds: ["m-1"] },
      })
    )?.fields
    expect(fields?.map(({ label, value }) => [label, value])).toEqual([
      ["Messages", "m-1"],
      ["Marked", "Sensitive"],
      ["recipientDomains", "none"],
      ["priority", "2"],
    ])
  })

  test("arguments that are not an object are shown as they came", () => {
    expect(
      buildCard(
        "lights.dim",
        JSON.stringify({ kind: "lights.dim", args: [40] })
      )?.fields
    ).toEqual([{ label: "args", value: "40" }])
  })

  const attached = (attachments: unknown) =>
    buildCard(
      "email.send",
      JSON.stringify({ kind: "email.send", args: { attachments } })
    )?.fields

  test("files are a row each, with all that the payload says of them", () => {
    expect(
      attached([
        {
          name: "a.pdf",
          mime: "application/pdf",
          size: 2400,
          documentId: "d1",
        },
        { name: "b.txt" },
      ])
    ).toEqual([
      {
        label: "Files",
        value: "a.pdf, b.txt",
        files: [
          {
            name: "a.pdf",
            mime: "application/pdf",
            size: 2400,
            documentId: "d1",
          },
          { name: "b.txt" },
        ],
      },
    ])
  })

  test("a file that says more than a row can show stays raw, so nothing is dropped", () => {
    expect(attached([{ name: "a.pdf", inline: true }])).toEqual([
      { label: "attachments", value: '{"name":"a.pdf","inline":true}' },
    ])
    expect(attached([{ size: 3 }])?.[0]?.value).toBe('{"size":3}')
    expect(attached(["a.pdf"])?.[0]).toEqual({
      label: "attachments",
      value: "a.pdf",
    })
  })

  test("text that is not an intent payload gives no card", () => {
    expect(buildCard("email.send", "not json")).toBeUndefined()
    expect(buildCard("email.send", "[1,2]")).toBeUndefined()
  })
})

describe("Things cards", () => {
  const NOW = new Date(2026, 9, 18, 12)
  const card = (kind: string, args: Record<string, unknown>) =>
    buildCard(kind, JSON.stringify({ kind, args }), NOW)

  test("a to-do being added or renamed is headed by its title", () => {
    expect(card("things.add_todo", { title: "Buy stamps" })?.title).toBe(
      "Buy stamps"
    )
    expect(
      card("things.update_todo", { id: "t1", title: "Buy blue stamps" })?.title
    ).toBe("Buy blue stamps")
    expect(card("things.complete_todo", { id: "t1" })?.title).toBe(
      "Complete a to-do"
    )
  })

  test("a to-do's id is marked, so a card can say what Things calls it", () => {
    const view = card("things.complete_todo", { id: "t1" })
    expect(view?.todoId).toBe("t1")
    expect(view?.fields).toEqual([
      { label: "To-do ID", value: "t1", todo: true },
    ])
    expect(card("apple.reminder_complete", { id: "r1" })).toMatchObject({
      fields: [{ label: "Reminder ID", value: "r1" }],
    })
    expect(card("apple.reminder_complete", { id: "r1" })?.todoId).toBe(
      undefined
    )
  })

  test("new tags and a saved draft say what they take away", () => {
    for (const [tags, value] of [
      [["Boat", "Errand"], "Boat, Errand"],
      [[], "None"],
    ])
      expect(card("things.update_todo", { id: "t1", tags })?.fields[1]).toEqual(
        {
          label: "Tags",
          value,
          remark: "This replaces all the tags the to-do has now",
        }
      )
    expect(
      card("things.add_todo", { title: "Order rope", tags: ["Boat"] })?.fields
    ).toContainEqual({ label: "Tags", value: "Boat" })
    expect(
      card("email.send", {
        to: ["ada@example.com"],
        subject: "Slides",
        body: "Hi",
        draftId: "d1",
      })?.fields
    ).toContainEqual({
      label: "Saved draft",
      value: "d1",
      remark: "Sending uses up this draft, so it leaves your drafts",
    })
  })

  test("days read as days, and one that is over says so", () => {
    expect(
      card("things.schedule_todo", { id: "t1", when: "2026-10-17" })?.fields[1]
    ).toEqual({
      label: "When",
      value: "Sat, Oct 17, 2026",
      remark: "This date has passed",
    })
    for (const [when, value] of [
      ["2026-10-18", "Sun, Oct 18, 2026"],
      ["tomorrow", "Tomorrow"],
      ["next spring", "next spring"],
    ])
      expect(
        card("things.schedule_todo", { id: "t1", when })?.fields[1]
      ).toEqual({ label: "When", value })
  })

  test("a deadline that is over is not called a schedule date", () => {
    expect(
      card("things.add_todo", { title: "Buy stamps", deadline: "2026-10-01" })
        ?.fields[1]
    ).toEqual({ label: "Deadline", value: "Thu, Oct 1, 2026" })
  })
})

test("restoring mail shows the labels each message gets back", () => {
  const view = buildCard(
    "email.untrash",
    JSON.stringify({
      kind: "email.untrash",
      args: {
        messageIds: ["m1", "m2"],
        priorLabels: [
          { messageId: "m1", labels: ["INBOX", "Work"] },
          { messageId: "m2", labels: ["INBOX"] },
        ],
        sourceIntentId: "i-0",
      },
    })
  )
  expect(view?.title).toBe("Restore 2 messages from trash")
  expect(view?.fields[1]).toEqual({
    label: "Labels to restore",
    value: "m1: INBOX, Work, m2: INBOX",
    items: ["m1: INBOX, Work", "m2: INBOX"],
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
    ).toEqual({ When: "Wed, Dec 23, 2026, all day" })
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
      When: "Wed, Dec 23 to Thu, Dec 24, 2026, all day",
      Invites: "None",
    })
  })

  test("an event that ends before it starts, or lacks an end, keeps each field as it was sent", () => {
    vi.stubEnv("TZ", "UTC")
    try {
      const shown = fields("calendar.edit", {
        start: "2026-12-23T10:00:00Z",
        end: "2026-12-23T09:00:00Z",
        allDay: false,
      })
      expect(
        Object.entries(shown).map(([label, value]) => [
          label,
          value.replace(/\s/g, " "),
        ])
      ).toEqual([
        ["Starts", "Wed, Dec 23, 2026, 10:00 AM UTC"],
        ["Ends", "Wed, Dec 23, 2026, 9:00 AM UTC"],
        ["All day", "No"],
      ])
      expect(
        Object.keys(fields("calendar.edit", { start: "2026-12-23T10:00:00Z" }))
      ).toEqual(["Starts"])
      expect(fields("calendar.edit", { start: "soon", end: "later" })).toEqual({
        Starts: "soon",
        Ends: "later",
      })
    } finally {
      vi.unstubAllEnvs()
    }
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
})

describe("card titles", () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["email.send", { to: ["a@x.invalid"] }, "Email to a@x.invalid"],
    ["email.send", {}, "Email"],
    ["email.draft", { to: ["a@x.invalid"] }, "Draft to a@x.invalid"],
    ["email.draft", {}, "Draft"],
    ["email.reply", {}, "Reply"],
    ["email.forward", { to: ["a@x.invalid"] }, "Forward to a@x.invalid"],
    ["email.forward", {}, "Forward"],
    [
      "email.send",
      { to: ["a@x.invalid", "b@x.invalid", "c@x.invalid"] },
      "Email to a@x.invalid and 2 more",
    ],
    // Copies counted, as in the row over the card.
    [
      "email.reply",
      { to: ["a@x.invalid"], cc: ["b@x.invalid"], bcc: ["c@x.invalid"] },
      "Reply to a@x.invalid and 2 more",
    ],
    ["email.draft", { cc: ["b@x.invalid"] }, "Draft to b@x.invalid"],
    ["email.label", { messageIds: ["1"] }, "Label 1 message"],
    ["email.archive", { messageIds: ["1", "2"] }, "Archive 2 messages"],
    [
      "email.markRead",
      { messageIds: ["1"], read: true },
      "Mark 1 message read",
    ],
    [
      "email.markRead",
      { messageIds: ["1"], read: false },
      "Mark 1 message unread",
    ],
    ["email.trash", { messageIds: ["1"] }, "Move 1 message to trash"],
    ["calendar.create", { title: "Lunch" }, "Lunch"],
    ["calendar.create", {}, "Send invitation"],
    ["calendar.edit", { title: "Lunch" }, "Lunch"],
    ["calendar.edit", {}, "Change event"],
    ["apple.event_create", { title: "Lunch" }, "Lunch"],
    ["apple.event_update", {}, "Change event"],
    ["apple.reminder_create", { title: "Call" }, "Call"],
    ["apple.reminder_complete", { id: "r" }, "Complete reminder"],
    ["calendar.delete", { eventUid: "u" }, "Cancel event"],
    ["reminder.create", { title: "Call" }, "Call"],
    ["reminder.create", {}, "Create reminder"],
    ["file.create", { path: "x/a.txt" }, "Create a.txt"],
    ["file.rename", { path: "x/a.txt", newName: "b" }, "Rename a.txt"],
    ["file.move", { path: "a.txt", toPath: "x/a.txt" }, "Move a.txt"],
    ["file.delete", { path: "x/a.txt" }, "Move a.txt to trash"],
    ["file.delete", {}, "Move a file to trash"],
    ["confirm.field", { field: "due_date" }, "Confirm due date"],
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
      { label: "Invites", value: "a, b", items: ["a", "b"] },
      { label: "count", value: "2" },
      { label: "nested", value: '{"k":1}' },
    ])
    expect(buildCard("email.send", '{"kind":"email.send"}')?.fields).toEqual([])
  })
})

test("each domain an email goes to is named beside its recipients, with how eido counts it", () => {
  const view = buildCard(
    "email.send",
    JSON.stringify({
      kind: "email.send",
      connector: "gmail",
      from: "owner@example.invalid",
      recipientDomains: [
        { domain: "example.com", kind: "business" },
        { domain: "gmail.com", kind: "provider" },
        { domain: "example.org", kind: "personal" },
      ],
      args: { subject: "Hi", body: "Hello", to: ["ada@example.com"] },
    })
  )
  expect(view?.fields.map(({ label, value }) => [label, value])).toEqual([
    ["To", "ada@example.com · Business"],
    // Every domain that stands beside no address is still in view.
    ["Domains", "gmail.com: Personal, example.org: Personal"],
    ["From", "owner@example.invalid (Gmail)"],
    ["Subject", "Hi"],
    ["Message", "Hello"],
  ])
})

test("a domain whose addresses are folded away keeps a row of its own, what makes it wait first", () => {
  const to = Array.from({ length: 6 }, (_, n) => `p${String(n)}@example.com`)
  const fields = (rest: object) =>
    buildCard(
      "email.send",
      JSON.stringify({
        kind: "email.send",
        recipientDomains: [
          { domain: "example.com", kind: "business" },
          { domain: "gmail.com", kind: "provider" },
        ],
        args: { subject: "Hi", body: "Hello", ...rest },
      })
    )?.fields.map(({ label, value }) => [label, value])
  expect(fields({ to: [...to, "kai@gmail.com"] })?.[1]).toEqual([
    "Domain",
    "gmail.com: Personal",
  ])
  // Written another way it is the same domain; the kind stands beside each address.
  expect(fields({ to: ["a@Example.com"], cc: ["kai@gmail.com"] })).toEqual([
    ["To", "a@Example.com · Business"],
    ["Cc", "kai@gmail.com · Personal"],
    ["Subject", "Hi"],
    ["Message", "Hello"],
  ])
})

describe("an email that asks to hear the replies", () => {
  const card = (
    whole: Record<string, unknown>,
    beside?: Parameters<typeof buildCard>[3]
  ) =>
    buildCard(
      "email.send",
      JSON.stringify({
        kind: "email.send",
        args: { to: ["ada@example.com"] },
        ...whole,
      }),
      new Date(),
      beside
    )?.fields.slice(1)
  const replies = { see: 45, hide: ["amounts"], days: 30 }

  test("says how much, for how long and what is hidden, as it is signed", () => {
    expect(card({ replies })).toEqual([
      {
        label: "Replies",
        value:
          "Claude gets a short summary of the replies, for 30 days after it is sent, with amounts hidden.",
        replies: true,
      },
    ])
  })

  test("says where the owner's rules leave less of it, and only there", () => {
    expect(
      card({ replies }, { party: "claude", repliesMost: { see: 5, hide: [] } })
    ).toMatchObject([
      {
        remark:
          "Your rules allow less. Claude gets only a count of the replies, for 30 days after it is sent.",
      },
    ])
    expect(
      card({ replies }, { repliesMost: { see: 60, hide: ["amounts"] } })?.[0]
    ).not.toHaveProperty("remark")
  })

  test("shows one it cannot read as it is written", () => {
    expect(card({ replies: { see: 45, hide: ["tone"], days: 30 } })).toEqual([
      { label: "Replies", value: '{"see":45,"hide":["tone"],"days":30}' },
    ])
  })

  test("says when it goes on with a conversation", () => {
    expect(
      card({ answers: { conversation: "x", messageId: "<a@b>" } })
    ).toEqual([
      {
        label: "Conversation",
        value: "An answer in one whose replies Claude hears",
      },
    ])
  })
})
