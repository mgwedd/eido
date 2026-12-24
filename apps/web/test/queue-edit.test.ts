import { afterEach, describe, expect, test, vi } from "vitest"
import {
  buildEditedIntent,
  editRefusal,
  editableFields,
  fromLocalInput,
  hasEditForm,
  hasEdits,
  toLocalInput,
} from "../lib/queue/edit"

const SEND = JSON.stringify({
  kind: "email.send",
  args: {
    to: ["a@example.invalid", "b@example.invalid"],
    cc: ["c@example.invalid"],
    subject: "Quote",
    body: "Hello",
    draftId: "draft-1",
  },
})

const SEND_FROM = JSON.stringify({
  kind: "email.send",
  connector: "gmail",
  from: "owner@Example.invalid",
  sensitivity: "sensitive",
  args: { to: ["a@example.invalid"], subject: "Quote", body: "Hello" },
})

const REPLY = JSON.stringify({
  kind: "email.reply",
  args: {
    messageId: "m-1",
    messageSha256: "ab".repeat(32),
    to: ["a@example.invalid"],
    body: "Hello",
    replyAll: false,
  },
})

const EVENT = JSON.stringify({
  kind: "calendar.create",
  args: {
    entity: "personal",
    title: "Lease review",
    start: "2026-11-01T14:00:00Z",
    end: "2026-11-01T15:00:00Z",
    allDay: false,
    location: "Office",
    description: "Bring the lease",
    guests: ["pm@example.invalid"],
  },
})

// Node reads TZ again when it changes, so a test can pin the device's zone.
const setTimeZone = (zone: string) => {
  vi.stubEnv("TZ", zone)
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("editableFields", () => {
  test("an email send offers To, Cc, Bcc, Subject and Message, and not the draft", () => {
    expect(editableFields(SEND)).toEqual([
      {
        key: "to",
        label: "To",
        type: "list",
        initial: "a@example.invalid, b@example.invalid",
      },
      {
        key: "cc",
        label: "Cc",
        type: "list",
        optional: true,
        initial: "c@example.invalid",
      },
      { key: "bcc", label: "Bcc", type: "list", optional: true, initial: "" },
      { key: "subject", label: "Subject", type: "text", initial: "Quote" },
      { key: "body", label: "Message", type: "block", initial: "Hello" },
    ])
  })

  test("an email send that names its address offers From; one that does not has no From", () => {
    const [from] = editableFields(SEND_FROM)
    expect(from).toEqual({
      key: "from",
      label: "From",
      type: "choice",
      source: "mailAccounts",
      initial: "gmail:owner@example.invalid",
    })
    const unnamed = JSON.stringify({
      ...(JSON.parse(SEND_FROM) as object),
      from: undefined,
    })
    expect(editableFields(unnamed).map((field) => field.key)).toEqual([
      "to",
      "cc",
      "bcc",
      "subject",
      "body",
    ])
  })

  test("a reply, which has no subject, offers To and Message", () => {
    expect(editableFields(REPLY).map((field) => field.label)).toEqual([
      "To",
      "Message",
    ])
  })

  test("a calendar event offers When (start and end), Attendees and Notes, not title or location", () => {
    setTimeZone("America/New_York")
    expect(editableFields(EVENT)).toEqual([
      {
        key: "start",
        label: "Starts",
        type: "datetime",
        group: "When",
        initial: "2026-11-01T09:00",
      },
      {
        key: "end",
        label: "Ends",
        type: "datetime",
        group: "When",
        initial: "2026-11-01T10:00",
      },
      {
        key: "guests",
        label: "Attendees",
        type: "list",
        initial: "pm@example.invalid",
      },
      {
        key: "description",
        label: "Notes",
        type: "block",
        initial: "Bring the lease",
      },
    ])
  })

  test("a change to an event shows only the designed fields it carries", () => {
    const change = JSON.stringify({
      kind: "calendar.edit",
      args: { eventUid: "uid-1", guests: [], title: "New title" },
    })
    expect(editableFields(change).map((field) => field.key)).toEqual(["guests"])
  })

  test("a kind with no designed form has nothing to edit", () => {
    const trash = JSON.stringify({
      kind: "email.trash",
      args: { messageIds: ["m-1"] },
    })
    expect(editableFields(trash)).toEqual([])
    const complete = JSON.stringify({
      kind: "things.complete_todo",
      args: { id: "t-1" },
    })
    expect(editableFields(complete)).toEqual([])
  })

  test("a value of the wrong shape or a time that cannot be read is left out", () => {
    const odd = JSON.stringify({
      kind: "calendar.create",
      args: { start: "soon", end: 5, guests: "pm@example.invalid" },
    })
    expect(editableFields(odd)).toEqual([])
  })

  test("a payload that is not an intent has nothing to edit", () => {
    expect(editableFields("not json")).toEqual([])
    expect(editableFields(JSON.stringify({ args: { to: ["x"] } }))).toEqual([])
    expect(
      editableFields(JSON.stringify({ kind: "email.send", args: [] }))
    ).toEqual([])
  })
})

describe("hasEditForm", () => {
  test.each([
    ["email.send", true],
    ["email.reply", true],
    ["calendar.create", true],
    ["calendar.edit", true],
    ["email.draft", true],
    ["email.forward", true],
    ["apple.event_create", true],
    ["apple.event_update", true],
    ["apple.reminder_create", true],
    ["file.create", true],
    ["file.rename", true],
    ["file.move", true],
    ["things.add_todo", true],
    ["things.add_project", true],
    ["things.schedule_todo", true],
    ["things.update_todo", true],
    // No Edit on the design: nothing to change before approving.
    ["email.archive", false],
    ["email.trash", false],
    ["email.untrash", false],
    ["email.label", false],
    ["email.markRead", false],
    ["calendar.delete", false],
    ["apple.reminder_complete", false],
    ["file.delete", false],
    ["things.complete_todo", false],
    ["things.cancel_todo", false],
    // Not an intent kind.
    ["reminder.create", false],
    ["toString", false],
  ])("%s", (kind, expected) => {
    expect(hasEditForm(kind)).toBe(expected)
  })
})

describe("local date and time", () => {
  test("shows an RFC 3339 time in the device's zone", () => {
    setTimeZone("America/New_York")
    expect(toLocalInput("2026-07-15T13:30:00Z")).toBe("2026-07-15T09:30")
    expect(toLocalInput("2026-07-15T08:30:00+05:30")).toBe("2026-07-14T23:00")
    expect(toLocalInput("not a time")).toBeUndefined()
  })

  test("writes a local time with the device's offset on that date", () => {
    setTimeZone("America/New_York")
    expect(fromLocalInput("2026-07-15T09:00")).toBe("2026-07-15T09:00:00-04:00")
    expect(fromLocalInput("2026-12-15T09:00")).toBe("2026-12-15T09:00:00-05:00")
    setTimeZone("Asia/Kolkata")
    expect(fromLocalInput("2026-07-15T09:00")).toBe("2026-07-15T09:00:00+05:30")
    setTimeZone("UTC")
    expect(fromLocalInput("2026-07-15T09:00")).toBe("2026-07-15T09:00:00+00:00")
  })

  test("passes a value that is not a local date and time through, for the gate to refuse", () => {
    expect(fromLocalInput("")).toBe("")
    expect(fromLocalInput("tomorrow")).toBe("tomorrow")
  })
})

describe("buildEditedIntent", () => {
  test("puts the edited values in and keeps every other argument as it was", () => {
    expect(
      buildEditedIntent(SEND, {
        to: "c@example.invalid ,  d@example.invalid,",
        body: "Hi",
      })
    ).toEqual({
      kind: "email.send",
      args: {
        to: ["c@example.invalid", "d@example.invalid"],
        cc: ["c@example.invalid"],
        subject: "Quote",
        body: "Hi",
        draftId: "draft-1",
      },
    })
  })

  test("keeps the connector, the address and the sensitivity mark beside the arguments", () => {
    expect(buildEditedIntent(SEND_FROM, { subject: "New quote" })).toEqual({
      kind: "email.send",
      connector: "gmail",
      from: "owner@Example.invalid",
      sensitivity: "sensitive",
      args: { to: ["a@example.invalid"], subject: "New quote", body: "Hello" },
    })
  })

  test("another From account changes the connector and the address together", () => {
    expect(
      buildEditedIntent(SEND_FROM, {
        from: "proton-mail:owner@proton.example.invalid",
      })
    ).toEqual({
      kind: "email.send",
      connector: "proton-mail",
      from: "owner@proton.example.invalid",
      sensitivity: "sensitive",
      args: { to: ["a@example.invalid"], subject: "Quote", body: "Hello" },
    })
  })

  test("an emptied Bcc is sent as an empty list", () => {
    const send = JSON.stringify({
      kind: "email.send",
      args: {
        to: ["a@example.invalid"],
        bcc: ["b@example.invalid"],
        subject: "Quote",
        body: "Hello",
      },
    })
    expect(buildEditedIntent(send, { bcc: "" })?.["args"]).toEqual({
      to: ["a@example.invalid"],
      bcc: [],
      subject: "Quote",
      body: "Hello",
    })
  })

  test("a time left as it was keeps its original text; a changed one is written in the device's zone", () => {
    setTimeZone("America/New_York")
    expect(
      buildEditedIntent(EVENT, {
        start: "2026-11-01T09:00",
        end: "2026-11-01T11:30",
        guests: "",
      })
    ).toEqual({
      kind: "calendar.create",
      args: {
        entity: "personal",
        title: "Lease review",
        start: "2026-11-01T14:00:00Z",
        end: "2026-11-01T11:30:00-05:00",
        allDay: false,
        location: "Office",
        description: "Bring the lease",
        guests: [],
      },
    })
  })

  test("is undefined for a payload that cannot be read", () => {
    expect(buildEditedIntent("{", {})).toBeUndefined()
  })
})

describe("hasEdits", () => {
  test("is false until a value differs from the card", () => {
    expect(hasEdits(SEND, {})).toBe(false)
    expect(hasEdits(SEND, { subject: "Quote" })).toBe(false)
    expect(hasEdits(SEND, { subject: "Quote 2" })).toBe(true)
  })
})

describe("editRefusal", () => {
  test("a tier change says why and leaves the fields editable", () => {
    expect(editRefusal({ code: "tier_changed", message: "x" })).toEqual({
      message:
        "This change moves the request to a different approval tier, so it was not saved. Turn it down and ask again instead.",
      locked: false,
      retry: false,
    })
  })

  test("an invalid edit carries the gate's own words", () => {
    expect(
      editRefusal({ code: "invalid_request", message: "to: not an address" })
    ).toEqual({
      message: "The gate could not accept these changes.",
      detail: "to: not an address",
      locked: false,
      retry: false,
    })
  })

  test("a forbidden edit locks the form", () => {
    expect(editRefusal({ code: "forbidden", message: "x" })).toEqual({
      message: "You cannot edit this request.",
      locked: true,
      retry: false,
    })
  })

  test("an unreachable gate offers Retry", () => {
    expect(editRefusal({ code: "network", message: "x" })).toEqual({
      message: "The gate is not reachable. Your changes are kept.",
      locked: false,
      retry: true,
    })
  })

  test("any other refusal shows the gate's message", () => {
    expect(editRefusal({ code: "other", message: "from the gate" })).toEqual({
      message: "from the gate",
      locked: false,
      retry: false,
    })
  })
})

const APPLE_TIMED = JSON.stringify({
  kind: "apple.event_create",
  args: {
    title: "Dentist",
    start: "2026-11-01T14:00:00Z",
    end: "2026-11-01T15:00:00Z",
    allDay: false,
    calendar: "Home",
    notes: "Bring the card",
  },
})

const APPLE_ALL_DAY = JSON.stringify({
  kind: "apple.event_update",
  args: {
    eventId: "ev-1",
    title: "Trip",
    start: "2026-11-01T00:00:00Z",
    end: "2026-11-03T00:00:00Z",
    allDay: true,
  },
})

describe("the new forms' fields", () => {
  test("an email draft offers its optional cc and bcc even when the payload has neither", () => {
    const draft = JSON.stringify({
      kind: "email.draft",
      args: { to: ["a@example.invalid"], subject: "Hi", body: "Text" },
    })
    expect(
      editableFields(draft).map((field) => [field.key, field.initial])
    ).toEqual([
      ["to", "a@example.invalid"],
      ["cc", ""],
      ["bcc", ""],
      ["subject", "Hi"],
      ["body", "Text"],
    ])
  })

  test("a forward offers To and an optional Note", () => {
    const forward = JSON.stringify({
      kind: "email.forward",
      args: { messageId: "m-1", to: ["a@example.invalid"] },
    })
    expect(
      editableFields(forward).map((field) => [field.label, field.initial])
    ).toEqual([
      ["To", "a@example.invalid"],
      ["Note", ""],
    ])
  })

  test("an Apple event shows its times in the device's zone, with All day as a switch", () => {
    setTimeZone("America/New_York")
    expect(
      editableFields(APPLE_TIMED).map((field) => [
        field.key,
        field.type,
        field.initial,
      ])
    ).toEqual([
      ["title", "text", "Dentist"],
      ["start", "datetime", "2026-11-01T09:00"],
      ["end", "datetime", "2026-11-01T10:00"],
      ["allDay", "toggle", "false"],
      ["location", "text", ""],
      ["notes", "block", "Bring the card"],
    ])
  })

  test("an all-day Apple event shows its dates as written, whatever the device's zone", () => {
    setTimeZone("America/Los_Angeles")
    const [, start, end, allDay] = editableFields(APPLE_ALL_DAY)
    expect([start?.initial, end?.initial, allDay?.initial]).toEqual([
      "2026-11-01T00:00",
      "2026-11-03T00:00",
      "true",
    ])
  })

  test("an Apple reminder offers an optional Due time", () => {
    const reminder = JSON.stringify({
      kind: "apple.reminder_create",
      args: { title: "Call", list: "Home" },
    })
    expect(
      editableFields(reminder).map((field) => [field.key, field.initial])
    ).toEqual([
      ["title", "Call"],
      ["due", ""],
      ["notes", ""],
    ])
  })

  test("a new file shows only the last segment of its path as File name", () => {
    const create = JSON.stringify({
      kind: "file.create",
      args: { path: "notes/2026/plan.md", content: "Lorem" },
    })
    expect(
      editableFields(create).map((field) => [field.label, field.initial])
    ).toEqual([
      ["File name", "plan.md"],
      ["Content", "Lorem"],
    ])
  })

  test("a Things to-do offers every designed optional field, empty when the payload has none", () => {
    const todo = JSON.stringify({
      kind: "things.add_todo",
      args: {
        title: "Pay rent",
        tags: ["home", "money"],
        deadline: "2026-12-01",
      },
    })
    expect(
      editableFields(todo).map((field) => [
        field.key,
        field.type,
        field.initial,
      ])
    ).toEqual([
      ["title", "text", "Pay rent"],
      ["notes", "block", ""],
      ["when", "when", ""],
      ["deadline", "date", "2026-12-01"],
      ["tags", "tags", "home, money"],
      ["checklist", "checklist", ""],
    ])
  })

  test("only a to-do or project being added offers This evening; Checklist is only on add_todo", () => {
    const fieldsOf = (kind: string) =>
      editableFields(JSON.stringify({ kind, args: { id: "t-1", title: "x" } }))
    const evening = (kind: string) =>
      fieldsOf(kind).find((field) => field.key === "when")?.evening === true
    expect(evening("things.add_todo")).toBe(true)
    expect(evening("things.add_project")).toBe(true)
    expect(evening("things.update_todo")).toBe(false)
    expect(
      editableFields(
        JSON.stringify({
          kind: "things.schedule_todo",
          args: { id: "t-1", when: "today" },
        })
      ).some((field) => field.evening === true)
    ).toBe(false)
    const hasChecklist = (kind: string) =>
      fieldsOf(kind).some((field) => field.key === "checklist")
    expect(hasChecklist("things.add_todo")).toBe(true)
    expect(hasChecklist("things.add_project")).toBe(false)
    expect(hasChecklist("things.update_todo")).toBe(false)
  })

  test("a checklist on the card is a JSON array of its items; one that is not a list of text gets no field", () => {
    const initial = (checklist: unknown) =>
      editableFields(
        JSON.stringify({
          kind: "things.add_todo",
          args: { title: "x", checklist },
        })
      ).find((field) => field.key === "checklist")?.initial
    expect(initial(["a", "b c"])).toBe('["a","b c"]')
    expect(initial([])).toBe("")
    expect(initial("a, b")).toBeUndefined()
    expect(initial([1])).toBeUndefined()
  })

  test("a deadline that is not a calendar date, such as 'tomorrow', gets no field", () => {
    const todo = JSON.stringify({
      kind: "things.add_todo",
      args: { title: "x", deadline: "tomorrow" },
    })
    expect(editableFields(todo).map((field) => field.key)).not.toContain(
      "deadline"
    )
  })

  test("scheduling a to-do requires When: it is offered with its current value", () => {
    const schedule = JSON.stringify({
      kind: "things.schedule_todo",
      args: { id: "t-1", when: "2026-12-05" },
    })
    expect(editableFields(schedule)).toEqual([
      {
        key: "when",
        label: "When",
        type: "when",
        optional: false,
        initial: "2026-12-05",
      },
    ])
  })

  test("an update to a to-do offers List, Project and Area as text", () => {
    const update = JSON.stringify({
      kind: "things.update_todo",
      args: { id: "t-1", list: "Inbox" },
    })
    expect(
      editableFields(update).map((field) => [field.key, field.initial])
    ).toEqual([
      ["title", ""],
      ["notes", ""],
      ["when", ""],
      ["deadline", ""],
      ["tags", ""],
      ["list", "Inbox"],
      ["project", ""],
      ["area", ""],
    ])
  })

  test("a project offers Area and a required Title", () => {
    const project = JSON.stringify({
      kind: "things.add_project",
      args: { title: "Move", area: "Home" },
    })
    const fields = editableFields(project)
    expect(fields.find((field) => field.key === "area")?.initial).toBe("Home")
    expect(fields.find((field) => field.key === "title")?.optional).toBe(
      undefined
    )
  })

  test("a field the payload lacks or holds in the wrong shape is left out; an absent optional one is still offered", () => {
    const draft = JSON.stringify({
      kind: "email.draft",
      args: { to: "a@example.invalid", cc: [7] },
    })
    expect(editableFields(draft).map((field) => field.key)).toEqual(["bcc"])
  })
})

describe("buildEditedIntent for the new kinds", () => {
  test("a changed Cc is written as a list and the untouched arguments stay", () => {
    const draft = JSON.stringify({
      kind: "email.draft",
      args: {
        to: ["a@example.invalid"],
        subject: "Hi",
        body: "Text",
        draftId: "d-1",
      },
    })
    expect(
      buildEditedIntent(draft, { cc: "b@example.invalid, c@example.invalid" })
    ).toEqual({
      kind: "email.draft",
      args: {
        to: ["a@example.invalid"],
        cc: ["b@example.invalid", "c@example.invalid"],
        subject: "Hi",
        body: "Text",
        draftId: "d-1",
      },
    })
  })

  test("an optional field the owner leaves empty is not added to the arguments", () => {
    const draft = JSON.stringify({
      kind: "email.draft",
      args: { to: ["a@example.invalid"], subject: "Hi", body: "Text" },
    })
    expect(buildEditedIntent(draft, { subject: "Hello" })).toEqual({
      kind: "email.draft",
      args: { to: ["a@example.invalid"], subject: "Hello", body: "Text" },
    })
  })

  test("a renamed new file keeps its folder", () => {
    const create = JSON.stringify({
      kind: "file.create",
      args: { path: "notes/2026/plan.md", content: "Lorem" },
    })
    expect(buildEditedIntent(create, { path: "plan-v2.md" })).toEqual({
      kind: "file.create",
      args: { path: "notes/2026/plan-v2.md", content: "Lorem" },
    })
  })

  test("a new file with no folder gets just the name", () => {
    const create = JSON.stringify({
      kind: "file.create",
      args: { path: "plan.md", content: "Lorem" },
    })
    expect(buildEditedIntent(create, { path: "other.md" })).toEqual({
      kind: "file.create",
      args: { path: "other.md", content: "Lorem" },
    })
  })

  test("turning All day on rewrites Starts and Ends to midnight of the dates shown, keeping the calendar", () => {
    setTimeZone("America/New_York")
    expect(buildEditedIntent(APPLE_TIMED, { allDay: "true" })).toEqual({
      kind: "apple.event_create",
      args: {
        title: "Dentist",
        start: "2026-11-01T00:00:00-04:00",
        end: "2026-11-01T00:00:00-04:00",
        allDay: true,
        calendar: "Home",
        notes: "Bring the card",
      },
    })
  })

  test("turning All day off gives Starts and Ends a time", () => {
    setTimeZone("UTC")
    expect(
      buildEditedIntent(APPLE_ALL_DAY, {
        allDay: "false",
        start: "2026-11-01T09:00",
        end: "2026-11-01T10:00",
      })
    ).toEqual({
      kind: "apple.event_update",
      args: {
        eventId: "ev-1",
        title: "Trip",
        start: "2026-11-01T09:00:00+00:00",
        end: "2026-11-01T10:00:00+00:00",
        allDay: false,
      },
    })
  })

  test("a new end date on an all-day event is written as that date at midnight", () => {
    setTimeZone("UTC")
    expect(
      buildEditedIntent(APPLE_ALL_DAY, { end: "2026-11-05T00:00" })
    ).toEqual({
      kind: "apple.event_update",
      args: {
        eventId: "ev-1",
        title: "Trip",
        start: "2026-11-01T00:00:00Z",
        end: "2026-11-05T00:00:00+00:00",
        allDay: true,
      },
    })
  })

  test("emptying an optional text, date or When removes it, and an emptied tag list is sent empty", () => {
    const todo = JSON.stringify({
      kind: "things.update_todo",
      args: {
        id: "t-1",
        notes: "Old",
        when: "today",
        deadline: "2026-12-01",
        tags: ["home"],
      },
    })
    expect(
      buildEditedIntent(todo, { notes: "", when: "", deadline: "", tags: "" })
    ).toEqual({ kind: "things.update_todo", args: { id: "t-1", tags: [] } })
  })

  test("emptying an optional time removes it from the arguments", () => {
    setTimeZone("UTC")
    const reminder = JSON.stringify({
      kind: "apple.reminder_create",
      args: { title: "Call", due: "2026-11-01T14:00:00Z", list: "Home" },
    })
    expect(buildEditedIntent(reminder, { due: "" })).toEqual({
      kind: "apple.reminder_create",
      args: { title: "Call", list: "Home" },
    })
  })

  test("adding an optional Due writes it in the device's zone", () => {
    setTimeZone("America/New_York")
    const reminder = JSON.stringify({
      kind: "apple.reminder_create",
      args: { title: "Call" },
    })
    expect(buildEditedIntent(reminder, { due: "2026-11-01T09:00" })).toEqual({
      kind: "apple.reminder_create",
      args: { title: "Call", due: "2026-11-01T09:00:00-05:00" },
    })
  })

  test("Things tags and When are written as the executor reads them", () => {
    const todo = JSON.stringify({
      kind: "things.add_todo",
      args: { title: "Pay rent", tags: ["home"] },
    })
    expect(
      buildEditedIntent(todo, {
        tags: "home, money",
        when: "today",
        deadline: "2026-12-01",
      })
    ).toEqual({
      kind: "things.add_todo",
      args: {
        title: "Pay rent",
        tags: ["home", "money"],
        when: "today",
        deadline: "2026-12-01",
      },
    })
  })

  test("This evening, Someday and a checklist are written as the executor reads them", () => {
    const todo = JSON.stringify({
      kind: "things.add_todo",
      args: { title: "Trip" },
    })
    expect(
      buildEditedIntent(todo, {
        when: "evening",
        checklist: '["passport","chargers"]',
      })
    ).toEqual({
      kind: "things.add_todo",
      args: {
        title: "Trip",
        when: "evening",
        checklist: ["passport", "chargers"],
      },
    })
    expect(buildEditedIntent(todo, { when: "someday" })).toEqual({
      kind: "things.add_todo",
      args: { title: "Trip", when: "someday" },
    })
  })

  test("emptying the checklist removes it; leaving it alone keeps the original items", () => {
    const todo = JSON.stringify({
      kind: "things.add_todo",
      args: { title: "Trip", checklist: ["passport"] },
    })
    expect(buildEditedIntent(todo, { checklist: "" })?.args).toEqual({
      title: "Trip",
    })
    expect(buildEditedIntent(todo, {})?.args).toEqual({
      title: "Trip",
      checklist: ["passport"],
    })
  })

  test("a When of 'tomorrow', which the form cannot show as a choice, is kept when left alone", () => {
    const schedule = JSON.stringify({
      kind: "things.schedule_todo",
      args: { id: "t-1", when: "tomorrow" },
    })
    expect(buildEditedIntent(schedule, {})).toEqual({
      kind: "things.schedule_todo",
      args: { id: "t-1", when: "tomorrow" },
    })
  })

  test("hasEdits sees a flipped All day switch", () => {
    expect(hasEdits(APPLE_TIMED, { allDay: "true" })).toBe(true)
    expect(hasEdits(APPLE_TIMED, { allDay: "false" })).toBe(false)
  })
})

const PICKER_EVENT = JSON.stringify({
  kind: "apple.event_create",
  args: {
    calendarId: "cal-home",
    title: "Dentist",
    start: "2026-11-01T14:00:00Z",
    end: "2026-11-01T15:00:00Z",
    allDay: false,
  },
})

const PICKER_REMINDER = JSON.stringify({
  kind: "apple.reminder_create",
  args: { listId: "list-errands", title: "Call" },
})

const MOVE = JSON.stringify({
  kind: "file.move",
  args: {
    root: "notes",
    path: "inbox/plan.md",
    toPath: "projects/2026/plan.md",
  },
})

describe("the Calendar, List and Folder pickers", () => {
  test("an Apple event's Calendar follows All day and holds the calendar id", () => {
    expect(
      editableFields(PICKER_EVENT)
        .filter((field) => field.type === "choice")
        .map((field) => [field.key, field.label, field.source, field.initial])
    ).toEqual([["calendarId", "Calendar", "calendars", "cal-home"]])
    expect(editableFields(PICKER_EVENT).map((field) => field.key)).toEqual([
      "title",
      "start",
      "end",
      "allDay",
      "calendarId",
      "location",
      "notes",
    ])
  })

  test("an Apple reminder's List sits after Due and holds the list id", () => {
    expect(editableFields(PICKER_REMINDER).map((field) => field.key)).toEqual([
      "title",
      "due",
      "listId",
      "notes",
    ])
    expect(
      editableFields(PICKER_REMINDER).find((field) => field.key === "listId")
    ).toMatchObject({
      label: "List",
      source: "reminderLists",
      initial: "list-errands",
    })
  })

  test("a file move offers one Folder field: the folder it moves to, within its own root", () => {
    expect(editableFields(MOVE)).toEqual([
      {
        key: "toPath",
        label: "Folder",
        type: "choice",
        source: "folders",
        root: "notes",
        initial: "projects/2026",
      },
    ])
  })

  test("a move to the top of the root shows an empty folder", () => {
    const move = JSON.stringify({
      kind: "file.move",
      args: { root: "notes", path: "inbox/plan.md", toPath: "plan.md" },
    })
    expect(editableFields(move)[0]?.initial).toBe("")
  })

  test("a file move without its root offers no Folder field, since there is nothing to list", () => {
    const move = JSON.stringify({
      kind: "file.move",
      args: { path: "inbox/plan.md", toPath: "projects/plan.md" },
    })
    expect(editableFields(move)).toEqual([])
  })

  test("a picked calendar and list replace calendarId and listId and keep everything else", () => {
    expect(buildEditedIntent(PICKER_EVENT, { calendarId: "cal-work" })).toEqual(
      {
        kind: "apple.event_create",
        args: {
          calendarId: "cal-work",
          title: "Dentist",
          start: "2026-11-01T14:00:00Z",
          end: "2026-11-01T15:00:00Z",
          allDay: false,
        },
      }
    )
    expect(buildEditedIntent(PICKER_REMINDER, { listId: "list-work" })).toEqual(
      {
        kind: "apple.reminder_create",
        args: { listId: "list-work", title: "Call" },
      }
    )
  })

  test("a picked folder becomes toPath with the file name kept", () => {
    expect(buildEditedIntent(MOVE, { toPath: "archive" })).toEqual({
      kind: "file.move",
      args: { root: "notes", path: "inbox/plan.md", toPath: "archive/plan.md" },
    })
    expect(buildEditedIntent(MOVE, { toPath: "a/b/c" })).toMatchObject({
      args: { toPath: "a/b/c/plan.md" },
    })
  })

  test("the root as the folder moves the file to the top level", () => {
    expect(buildEditedIntent(MOVE, { toPath: "" })).toMatchObject({
      args: { toPath: "plan.md" },
    })
  })

  test("a folder left as it was keeps toPath exactly", () => {
    expect(buildEditedIntent(MOVE, { toPath: "projects/2026" })).toEqual({
      kind: "file.move",
      args: {
        root: "notes",
        path: "inbox/plan.md",
        toPath: "projects/2026/plan.md",
      },
    })
    expect(hasEdits(MOVE, { toPath: "projects/2026" })).toBe(false)
    expect(hasEdits(MOVE, { toPath: "archive" })).toBe(true)
  })
})

describe("how eido counts each domain", () => {
  const payload = JSON.stringify({
    kind: "email.send",
    connector: "gmail",
    from: "owner@example.invalid",
    recipientDomains: [
      { domain: "example.com", kind: "business" },
      { domain: "gmail.com", kind: "provider" },
      { domain: "example.org", kind: "personal" },
    ],
    args: {
      to: ["ada@Example.com"],
      cc: ["bea@gmail.com", "cy@example.org"],
      subject: "Hi",
      body: "Hello",
    },
  })
  const domainsWith = (values: Record<string, string>) =>
    (buildEditedIntent(payload, values) as { recipientDomains?: unknown })
      .recipientDomains

  test("each domain is a choice after the recipients, but not a mail provider's", () => {
    expect(
      editableFields(payload).map(({ key, initial }) => [key, initial])
    ).toEqual([
      ["from", "gmail:owner@example.invalid"],
      ["to", "ada@Example.com"],
      ["cc", "bea@gmail.com, cy@example.org"],
      ["bcc", ""],
      ["domain:example.com", "business"],
      ["domain:example.org", "personal"],
      ["subject", "Hi"],
      ["body", "Hello"],
    ])
  })

  test("a changed choice is an edit, and nothing else in the payload moves", () => {
    const values = { "domain:example.com": "personal" }
    expect(hasEdits(payload, values)).toBe(true)
    expect(buildEditedIntent(payload, values)).toEqual({
      ...(JSON.parse(payload) as object),
      recipientDomains: [
        { domain: "example.com", kind: "personal" },
        { domain: "gmail.com", kind: "provider" },
        { domain: "example.org", kind: "personal" },
      ],
    })
  })

  test("a domain leaves with its last recipient, and a typed one is not answered for", () => {
    expect(
      domainsWith({
        to: "dee@example.net",
        cc: "cy@example.org",
        "domain:gmail.com": "business",
      })
    ).toEqual([{ domain: "example.org", kind: "personal" }])
    expect(domainsWith({ "domain:gmail.com": "business" })).toContainEqual({
      domain: "gmail.com",
      kind: "provider",
    })
  })
})
