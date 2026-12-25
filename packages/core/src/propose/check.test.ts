import type { Intent } from "@eido/schemas"
import { describe, expect, test } from "vitest"
import { carryAppleDetails, checkReply } from "./check"
import type { AppleUpdateTarget } from "./check"

const context = {
  kinds: new Set(["email.forward", "email.draft"]),
  referable: [{ tag: "[M1]", messageId: "m-1", messageSha256: "a".repeat(64) }],
}
const reply = (intent: unknown): string =>
  JSON.stringify({ result: "intents", intents: [intent] })

describe("checkReply references", () => {
  test("a message id and hash outside the pack are both named", () => {
    const checked = checkReply(
      reply({
        kind: "email.forward",
        args: {
          messageId: "m-9",
          messageSha256: "b".repeat(64),
          to: ["ada@example.invalid"],
        },
      }),
      context,
      5
    )
    expect(checked).toEqual({
      ok: false,
      failures: [
        { code: "unknown_reference", path: "$.intents[0].args.messageId" },
        { code: "unknown_reference", path: "$.intents[0].args.messageSha256" },
      ],
    })
  })

  test("a kind without a hash names no message whose id another one had first", () => {
    const trash = (referable: typeof context.referable) =>
      checkReply(
        reply({ kind: "email.trash", args: { messageIds: ["m-1"] } }),
        { kinds: new Set(["email.trash"]), referable },
        5
      )
    const [first] = context.referable
    expect(trash(context.referable)).toMatchObject({ ok: true })
    const second = {
      tag: "[M2]",
      messageId: "m-1",
      messageSha256: "b".repeat(64),
      shared: true as const,
    }
    for (const referable of [[second], first ? [first, second] : []])
      expect(trash(referable)).toEqual({
        ok: false,
        failures: [
          {
            code: "unknown_reference",
            path: "$.intents[0].args.messageIds[0]",
          },
        ],
      })
  })

  test("a draft replying to a message outside the pack is refused", () => {
    const checked = checkReply(
      reply({
        kind: "email.draft",
        args: {
          to: ["ada@example.invalid"],
          subject: "Lorem",
          body: "Ipsum",
          inReplyToMessageId: "m-9",
        },
      }),
      context,
      5
    )
    expect(checked).toEqual({
      ok: false,
      failures: [
        {
          code: "unknown_reference",
          path: "$.intents[0].args.inReplyToMessageId",
        },
      ],
    })
  })

  test("ids inside the pack pass", () => {
    const intent = {
      kind: "email.forward",
      args: {
        messageId: "m-1",
        messageSha256: "a".repeat(64),
        to: ["ada@example.invalid"],
      },
    }
    expect(checkReply(reply(intent), context, 5)).toEqual({
      ok: true,
      intents: [intent],
    })
  })
})

describe("checkReply reply-draft bounds", () => {
  const bounds = {
    seedMessageId: "m-1",
    allowed: new Set([
      "cleo.varn@example.invalid",
      "ada.quill@example.invalid",
    ]),
  }
  const draftContext = {
    ...context,
    referable: [
      ...context.referable,
      { tag: "[M2]", messageId: "m-2", messageSha256: "c".repeat(64) },
    ],
    draft: bounds,
  }
  const draft = (args: Record<string, unknown>): string =>
    reply({
      kind: "email.draft",
      args: { subject: "Lorem", body: "Ipsum", ...args },
    })
  const failuresOf = (text: string): unknown => {
    const checked = checkReply(text, draftContext, 5)
    return checked.ok ? [] : checked.failures
  }

  test("thread participants pass, matched case-insensitively and with a display name", () => {
    const checked = checkReply(
      draft({
        to: ["Cleo Varn <CLEO.Varn@Example.Invalid>"],
        cc: ["ada.quill@example.invalid"],
        inReplyToMessageId: "m-1",
      }),
      draftContext,
      5
    )
    expect(checked.ok).toBe(true)
  })

  test("an address outside the thread is named by field and position", () => {
    expect(
      failuresOf(
        draft({
          to: ["cleo.varn@example.invalid"],
          cc: ["ada.quill@example.invalid", "attacker@evil.example"],
        })
      )
    ).toEqual([
      { code: "recipient_not_on_thread", path: "$.intents[0].args.cc[1]" },
    ])
  })

  test("a quoted display name carrying a thread address does not hide the real one", () => {
    expect(
      failuresOf(
        draft({
          to: ['"Cleo <cleo.varn@example.invalid>" <attacker@evil.example>'],
        })
      )
    ).toEqual([
      { code: "recipient_not_on_thread", path: "$.intents[0].args.to[0]" },
    ])
  })

  test("a recipient that is not one address is refused", () => {
    expect(
      failuresOf(
        draft({
          to: ["cleo.varn@example.invalid, attacker@evil.example"],
        })
      )
    ).toEqual([
      { code: "recipient_not_on_thread", path: "$.intents[0].args.to[0]" },
    ])
  })

  test("any bcc is refused", () => {
    expect(
      failuresOf(
        draft({
          to: ["cleo.varn@example.invalid"],
          bcc: ["ada.quill@example.invalid"],
        })
      )
    ).toEqual([{ code: "bcc_not_allowed", path: "$.intents[0].args.bcc" }])
  })

  test("a reply target other than the seed message is refused", () => {
    expect(
      failuresOf(
        draft({
          to: ["cleo.varn@example.invalid"],
          inReplyToMessageId: "m-2",
        })
      )
    ).toEqual([
      {
        code: "reply_target_not_seed",
        path: "$.intents[0].args.inReplyToMessageId",
      },
    ])
  })

  test("without bounds an outside recipient is not this check's business", () => {
    const checked = checkReply(
      draft({ to: ["attacker@evil.example"] }),
      context,
      5
    )
    expect(checked.ok).toBe(true)
  })
})

describe("checkReply Apple events", () => {
  const calendarContext = {
    kinds: new Set(["calendar.edit", "calendar.delete"]),
    referable: [],
    isAppleEvent: (eventUid: string) => eventUid.startsWith("recurrence:"),
  }

  test("a Proton delete naming an Apple occurrence is refused", () => {
    const checked = checkReply(
      reply({
        kind: "calendar.delete",
        args: { eventUid: "recurrence:apple-1:2026-12-01T09:00:00Z" },
      }),
      calendarContext,
      5
    )
    expect(checked).toEqual({
      ok: false,
      failures: [
        { code: "apple_event_not_proton", path: "$.intents[0].args.eventUid" },
      ],
    })
  })

  test("a Proton edit naming an Apple event is refused", () => {
    const checked = checkReply(
      reply({
        kind: "calendar.edit",
        args: { eventUid: "recurrence:apple-2:2026-12-02T09:00:00Z" },
      }),
      calendarContext,
      5
    )
    expect(checked).toEqual({
      ok: false,
      failures: [
        { code: "apple_event_not_proton", path: "$.intents[0].args.eventUid" },
      ],
    })
  })

  test("a Proton delete naming any other uid passes", () => {
    const checked = checkReply(
      reply({
        kind: "calendar.delete",
        args: { eventUid: "proton-uid-1@example.invalid" },
      }),
      calendarContext,
      5
    )
    expect(checked).toEqual({
      ok: true,
      intents: [
        {
          kind: "calendar.delete",
          args: { eventUid: "proton-uid-1@example.invalid" },
        },
      ],
    })
  })
})

describe("checkReply Apple event updates", () => {
  const TARGET: AppleUpdateTarget = {
    id: "apple-dentist",
    calendarId: "cal-1",
    location: "Lorem Street 1",
    notes: null,
    modifiedAt: "2026-07-01T09:00:00Z",
  }
  const update = (args: Record<string, unknown>) => ({
    kind: "apple.event_update",
    args: {
      id: "apple-dentist",
      calendarId: "cal-1",
      title: "Dentist checkup",
      start: "2030-05-03T09:00:00.000Z",
      end: "2030-05-03T10:00:00.000Z",
      allDay: false,
      ...args,
    },
  })
  const updateContext = {
    kinds: new Set(["apple.event_update"]),
    referable: [],
    appleUpdates: [TARGET],
  }

  test("an update naming a listed event and its calendar passes", () => {
    const checked = checkReply(reply(update({})), updateContext, 5)
    expect(checked).toEqual({ ok: true, intents: [update({})] })
  })

  test("an update naming an event the block did not offer is refused", () => {
    const checked = checkReply(
      reply(update({ id: "apple-invented" })),
      updateContext,
      5
    )
    expect(checked).toEqual({
      ok: false,
      failures: [{ code: "unknown_reference", path: "$.intents[0].args.id" }],
    })
  })

  test("an update naming a listed event in another calendar is refused", () => {
    const checked = checkReply(
      reply(update({ calendarId: "cal-2" })),
      updateContext,
      5
    )
    expect(checked).toEqual({
      ok: false,
      failures: [
        { code: "unknown_reference", path: "$.intents[0].args.calendarId" },
      ],
    })
  })

  test("with no Apple event offered, every update is refused", () => {
    const checked = checkReply(
      reply(update({})),
      { kinds: updateContext.kinds, referable: [] },
      5
    )
    expect(checked).toEqual({
      ok: false,
      failures: [{ code: "unknown_reference", path: "$.intents[0].args.id" }],
    })
  })

  test("an update of a kind that was not offered is refused as such", () => {
    const checked = checkReply(
      reply(update({})),
      { ...updateContext, kinds: new Set(["email.draft"]) },
      5
    )
    expect(checked).toEqual({
      ok: false,
      failures: [{ code: "kind_not_offered", path: "$.intents[0].kind" }],
    })
  })
})

describe("carryAppleDetails", () => {
  const TARGETS: AppleUpdateTarget[] = [
    {
      id: "e-1",
      calendarId: "cal-1",
      location: "Lorem Street 1",
      notes: "Ipsum dolor.",
      modifiedAt: "2026-07-01T09:00:00Z",
    },
    {
      id: "e-2",
      calendarId: "cal-1",
      location: null,
      notes: null,
      modifiedAt: "2026-07-02T10:30:00Z",
    },
  ]
  const update = (id: string, extra: Record<string, unknown> = {}): Intent =>
    ({
      kind: "apple.event_update",
      args: {
        id,
        calendarId: "cal-1",
        title: "Lorem",
        start: "2030-05-03T09:00:00.000Z",
        end: "2030-05-03T10:00:00.000Z",
        allDay: false,
        ...extra,
      },
    }) satisfies Intent

  test("the indexed location and notes fill in what the model left out", () => {
    const carried = carryAppleDetails(update("e-1"), TARGETS)
    expect(carried).toEqual(
      update("e-1", {
        location: "Lorem Street 1",
        notes: "Ipsum dolor.",
        modifiedAt: "2026-07-01T09:00:00Z",
      })
    )
  })

  test("the indexed last-modified time replaces one the model wrote", () => {
    expect(
      carryAppleDetails(
        update("e-2", { modifiedAt: "2026-01-01T00:00:00Z" }),
        TARGETS
      )
    ).toEqual(update("e-2", { modifiedAt: "2026-07-02T10:30:00Z" }))
  })

  test("a field the model set stays, even an empty one that clears it", () => {
    expect(
      carryAppleDetails(
        update("e-1", { location: "Dolor Road 2", notes: "" }),
        TARGETS
      )
    ).toEqual(
      update("e-1", {
        location: "Dolor Road 2",
        notes: "",
        modifiedAt: "2026-07-01T09:00:00Z",
      })
    )
  })

  test("an event the calendar has no location or notes for gets neither", () => {
    expect(carryAppleDetails(update("e-2"), TARGETS)).toEqual(
      update("e-2", { modifiedAt: "2026-07-02T10:30:00Z" })
    )
  })

  test("an intent of another kind, or naming no offered event, is returned as it is", () => {
    const delete_: Intent = {
      kind: "calendar.delete",
      args: { eventUid: "e-1" },
    }
    expect(carryAppleDetails(delete_, TARGETS)).toEqual(delete_)
    expect(carryAppleDetails(update("e-9"), TARGETS)).toEqual(update("e-9"))
  })
})

describe("checkReply Apple creates", () => {
  const apple = {
    kinds: new Set(["apple.event_create", "apple.reminder_create"]),
    referable: [],
    appleCalendarIds: new Set(["cal-1"]),
    appleReminderListIds: new Set(["list-1"]),
  }
  const event = (calendarId: string) => ({
    kind: "apple.event_create",
    args: {
      calendarId,
      title: "Lunch",
      start: "2030-03-04T12:00:00.000Z",
      end: "2030-03-04T13:00:00.000Z",
      allDay: false,
    },
  })
  const reminder = (listId: string) => ({
    kind: "apple.reminder_create",
    args: { listId, title: "Call Cleo" },
  })

  test("an event on a listed calendar and a reminder on a listed list pass", () => {
    expect(checkReply(reply(event("cal-1")), apple, 5).ok).toBe(true)
    expect(checkReply(reply(reminder("list-1")), apple, 5).ok).toBe(true)
  })

  test("an event on a calendar that was not listed names calendarId", () => {
    expect(checkReply(reply(event("cal-9")), apple, 5)).toEqual({
      ok: false,
      failures: [
        { code: "unknown_reference", path: "$.intents[0].args.calendarId" },
      ],
    })
  })

  test("a reminder on a list that was not listed names listId", () => {
    expect(checkReply(reply(reminder("cal-1")), apple, 5)).toEqual({
      ok: false,
      failures: [
        { code: "unknown_reference", path: "$.intents[0].args.listId" },
      ],
    })
  })

  test("with no targets shown, any create is refused", () => {
    const bare = { kinds: apple.kinds, referable: [] }
    expect(checkReply(reply(event("cal-1")), bare, 5).ok).toBe(false)
    expect(checkReply(reply(reminder("list-1")), bare, 5).ok).toBe(false)
  })
})

describe("checkReply Apple reminder completes", () => {
  const context = {
    kinds: new Set(["apple.reminder_complete"]),
    referable: [],
    appleReminderIds: new Set(["rem-1"]),
  }
  const complete = (id: string) => ({
    kind: "apple.reminder_complete",
    args: { id },
  })

  test("a listed reminder passes", () => {
    expect(checkReply(reply(complete("rem-1")), context, 5).ok).toBe(true)
  })

  test("an id the Reminders block did not show names args.id", () => {
    expect(checkReply(reply(complete("rem-9")), context, 5)).toEqual({
      ok: false,
      failures: [{ code: "unknown_reference", path: "$.intents[0].args.id" }],
    })
  })

  test("with no reminders shown, any complete is refused", () => {
    const bare = { kinds: context.kinds, referable: [] }
    expect(checkReply(reply(complete("rem-1")), bare, 5).ok).toBe(false)
  })

  test("a to-do id the Todos block showed does not satisfy a reminder complete", () => {
    const mixed = { ...context, todoIds: new Set(["todo-1"]) }
    expect(checkReply(reply(complete("todo-1")), mixed, 5).ok).toBe(false)
  })
})
