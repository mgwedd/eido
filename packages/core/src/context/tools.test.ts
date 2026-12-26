import {
  MODEL_INTENT_KINDS,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
} from "@eido/schemas"
import { describe, expect, test } from "vitest"
import type { ToolDef } from "../inference/types"
import {
  ID_DEPENDENT_THINGS_KINDS,
  detectAreas,
  asksForEvent,
  namesEventCreation,
  namesReminderCompletion,
  namesReminderCreation,
  selectTools,
} from "./tools"

const tool = (name: string): ToolDef => ({
  type: "function",
  function: { name },
})

// The intent verbs from the schemas, plus read verbs a caller adds for lookups.
const READS = ["index.search", "email.read", "calendar.list"]
const CATALOG: ToolDef[] = [...MODEL_INTENT_KINDS, ...READS].map(tool)
const names = (tools: ToolDef[]) => tools.map((t) => t.function.name)

describe("selectTools", () => {
  test("an email request gets the email verbs and read verbs, no calendar or file writes", () => {
    expect(
      names(
        selectTools(
          { text: "archive the invoice emails from John", task: "propose" },
          CATALOG
        )
      )
    ).toEqual([
      "calendar.list",
      "email.archive",
      "email.draft",
      "email.forward",
      "email.label",
      "email.markRead",
      "email.read",
      "email.reply",
      "email.send",
      "email.trash",
      "index.search",
    ])
  })

  test("an unrecognized request gets read verbs only", () => {
    expect(
      names(
        selectTools({ text: "what about tomorrow?", task: "propose" }, CATALOG)
      )
    ).toEqual(["calendar.list", "email.read", "index.search"])
  })

  test("an ask request never gets a write verb", () => {
    expect(
      names(
        selectTools(
          { text: "archive the invoice emails", task: "ask" },
          CATALOG
        )
      )
    ).toEqual(["calendar.list", "email.read", "index.search"])
  })

  test("a reminder request is never offered reminder.create, which the gate has no operation for; file requests get file verbs", () => {
    expect(
      names(
        selectTools(
          { text: "set a reminder for the meeting", task: "propose" },
          [
            tool("reminder.create"),
            tool("calendar.create"),
            tool("file.create"),
          ]
        )
      )
    ).toEqual(["calendar.create"])
    expect(
      names(
        selectTools(
          { text: "rename the PDF", task: "propose" },
          CATALOG.filter((t) => !READS.includes(t.function.name))
        )
      )
    ).toEqual(["file.create", "file.delete", "file.move", "file.rename"])
  })

  test("money-movement and permanent-delete verbs are never returned", () => {
    const hostile = [
      "email.payment",
      "bank.transfer",
      "email.permanentDelete",
      "file.purge",
      "payments.list",
    ].map(tool)
    expect(
      selectTools(
        { text: "pay the invoice email and purge the file", task: "propose" },
        [...hostile, tool("email.archive")]
      ).map((t) => t.function.name)
    ).toEqual(["email.archive"])
  })

  test("a write verb with no known area is never returned", () => {
    expect(
      selectTools({ text: "email the team", task: "propose" }, [
        tool("crm.update"),
        tool(""),
      ])
    ).toEqual([])
  })

  test("the Apple kinds are offered for a propose request that names their area; apple.reminder_complete only for a request that finishes a reminder", () => {
    const apple = (text: string, task: "ask" | "propose" = "propose") =>
      names(selectTools({ text, task }, CATALOG)).filter((n) =>
        n.startsWith("apple.")
      )
    expect(apple("move the dentist appointment to friday")).toEqual([
      "apple.event_create",
      "apple.event_update",
    ])
    expect(apple("add a dentist appointment on friday at 9")).toEqual([
      "apple.event_create",
      "apple.event_update",
    ])
    expect(apple("remind me to call Cleo tomorrow")).toEqual([
      "apple.reminder_create",
    ])
    expect(apple("remind me about the dentist appointment")).toEqual([
      "apple.event_create",
      "apple.event_update",
      "apple.reminder_create",
    ])
    expect(apple("mark the reminder as complete")).toEqual([
      "apple.reminder_complete",
      "apple.reminder_create",
    ])
    expect(apple("mark the passport reminder as done")).toEqual([
      "apple.reminder_complete",
      "apple.reminder_create",
    ])
    expect(apple("tick off the dentist reminder")).toContain(
      "apple.reminder_complete"
    )
    expect(apple("remind me to finish the report")).toEqual([
      "apple.reminder_create",
    ])
    expect(apple("mark the passport reminder as done", "ask")).toEqual([])
    expect(apple("move the dentist appointment to friday", "ask")).toEqual([])
    expect(apple("remind me to call Cleo", "ask")).toEqual([])
    expect(apple("archive the invoice emails")).toEqual([])
    expect(apple("rename the PDF")).toEqual([])
  })

  test("every kind offered for any request has a connector operation the gate can pin", () => {
    const operated = new Set(
      Object.values(REVIEWED_MANIFESTS).flatMap((manifest) => {
        const checked = validateConnectorManifest(manifest)
        return checked.ok
          ? checked.value.operations.map((o) => o.intentKind)
          : []
      })
    )
    const requests = [
      "archive the invoice emails and reply to Cleo",
      "add the dentist to my calendar, move the meeting and cancel the invite",
      "remind me to call Cleo tomorrow",
      "set a reminder for the meeting",
      "mark the passport reminder as done",
      "rename the PDF in the documents folder",
      "add a todo, complete the task and start a new project called Garden",
      "cancel, complete, reschedule and update my todo",
    ]
    const offered = new Set(
      requests.flatMap((text) =>
        names(selectTools({ text, task: "propose" }, CATALOG)).filter(
          (n) => !READS.includes(n)
        )
      )
    )
    expect([...offered].filter((kind) => !operated.has(kind))).toEqual([])
    expect(offered).toContain("apple.reminder_create")
    expect(offered).toContain("apple.reminder_complete")
  })

  test("a gate-derived restore intent is never offered to the model", () => {
    expect(
      names(
        selectTools({ text: "restore the trashed email", task: "propose" }, [
          tool("email.untrash"),
          tool("email.trash"),
        ])
      )
    ).toEqual(["email.trash"])
  })

  test("a todo or project request is offered the two Things kinds that need no id", () => {
    for (const text of [
      "add a todo to call the dentist",
      "add a to-do: renew passport",
      "create a task for the report",
      "start a new project called Garden",
    ])
      expect(
        names(selectTools({ text, task: "propose" }, CATALOG)).filter((n) =>
          n.startsWith("things.")
        )
      ).toEqual(["things.add_project", "things.add_todo"])
  })

  test("a request that only acts on an existing todo is not offered the creating Things kinds", () => {
    const things = (text: string) =>
      names(selectTools({ text, task: "propose" }, CATALOG)).filter((n) =>
        n.startsWith("things.")
      )
    expect(
      things(
        "Change the todo to renew the library card: add the tag errands and set the deadline 2025-08-01."
      )
    ).toEqual(["things.update_todo"])
    expect(things("mark the dentist task as done")).toEqual([
      "things.complete_todo",
    ])
    expect(things("Reschedule the report task to Friday")).toEqual([
      "things.schedule_todo",
    ])
    // A creation phrase keeps them, even beside an action on an existing todo.
    expect(things("cancel the old todo and add a todo to call Ana")).toEqual([
      "things.add_project",
      "things.add_todo",
      "things.cancel_todo",
    ])
    expect(
      things("rename the garden todo and create a project called Shed")
    ).toEqual(["things.add_project", "things.add_todo", "things.update_todo"])
  })

  test("an email-only request is not offered Things kinds", () => {
    expect(
      names(
        selectTools(
          { text: "archive the invoice emails", task: "propose" },
          CATALOG
        )
      ).filter((n) => n.startsWith("things."))
    ).toEqual([])
  })

  test("a file name or a projects folder does not open the Things kinds", () => {
    for (const text of [
      "Create a file notes/todo.txt containing hello",
      "In the projects folder, rename a.txt to b.txt",
      'Create a calendar meeting "Project kickoff" on the work calendar',
    ])
      expect(detectAreas(text)).not.toContain("things")
  })

  test("an id-dependent Things kind is offered only for its action, in a Things request, to propose", () => {
    const offered = (text: string, task: "propose" | "ask" = "propose") =>
      names(selectTools({ text, task }, CATALOG)).filter((n) =>
        ID_DEPENDENT_THINGS_KINDS.has(n)
      )
    expect(offered("cancel my passport todo")).toEqual(["things.cancel_todo"])
    expect(offered("mark the dentist task as done")).toEqual([
      "things.complete_todo",
    ])
    expect(offered("reschedule the report task to Friday")).toEqual([
      "things.schedule_todo",
    ])
    expect(offered("rename the garden todo to Garden shed")).toEqual([
      "things.update_todo",
    ])
    expect(offered("complete, cancel, reschedule and update my todo")).toEqual([
      "things.cancel_todo",
      "things.complete_todo",
      "things.schedule_todo",
      "things.update_todo",
    ])
    // Add-only, no Things word, and the ask path get none.
    expect(offered("add a todo to call the dentist")).toEqual([])
    expect(offered("cancel the meeting with Ana")).toEqual([])
    expect(offered("cancel my passport todo", "ask")).toEqual([])
    expect(MODEL_INTENT_KINDS).toEqual(
      expect.arrayContaining([...ID_DEPENDENT_THINGS_KINDS])
    )
  })

  test("output order does not depend on catalog order", () => {
    const request = {
      text: "reply to the email and book a meeting",
      task: "propose",
    } as const
    const forward = names(selectTools(request, CATALOG))
    const reversed = names(selectTools(request, [...CATALOG].reverse()))
    expect(reversed).toEqual(forward)
    expect(forward).toEqual([...forward].sort())
  })
})

describe("asksForEvent", () => {
  test.each([
    ["add lunch with Cleo to my calendar and remind me to call her", true],
    ["remind me to call Cleo and put lunch on my calendar", true],
    ["create a reminder to call Cleo, then schedule lunch", true],
    ["schedule lunch with Cleo", true],
    ["remind me about the meeting", false],
    ["remind me to book the dentist appointment", false],
    ["add a new reminder to check my calendar", false],
    ["email Cleo about the meeting", false],
    ["email Cleo about the new meeting", false],
    ["remind me about the meeting and email Cleo the new agenda", false],
    ["remind me about the meeting and make copies of the slides", false],
    ["schedule the passport to-do for Friday", false],
    ["add a to-do to plan the meeting", false],
    ["schedule lunch with Cleo and complete the passport to-do", true],
  ])("%s: %s", (text, asks) => {
    expect(asksForEvent(text)).toBe(asks)
  })
})

describe("namesEventCreation", () => {
  test("a request that starts an event is a creation; one that only changes an event is not", () => {
    expect(namesEventCreation("add a dentist appointment on friday")).toBe(true)
    expect(namesEventCreation("schedule lunch with Cleo")).toBe(true)
    expect(namesEventCreation("put a new meeting in the calendar")).toBe(true)
    expect(namesEventCreation("move the dentist appointment to friday")).toBe(
      false
    )
    expect(namesEventCreation("reschedule the dentist appointment")).toBe(false)
    expect(namesEventCreation("add the notes bring forms to the dentist")).toBe(
      false
    )
  })
})

describe("detectAreas", () => {
  test("finds each area by keyword", () => {
    expect(detectAreas("move the meeting and file the report")).toEqual([
      "calendar",
      "files",
    ])
    expect(detectAreas("add a todo and email it")).toEqual(["email", "things"])
    expect(detectAreas("nothing relevant")).toEqual([])
  })
})

describe("reminder request wording", () => {
  test.each([
    ["mark the passport reminder as done", true],
    ["complete the dentist reminders", true],
    ["tick off my reminder about the bins", true],
    ["remind me to finish the report", false],
    ["I am done, remind me tomorrow", false],
  ])("namesReminderCompletion(%j) is %s", (text, expected) => {
    expect(namesReminderCompletion(text)).toBe(expected)
  })

  test.each([
    ["add a reminder to call Cleo", true],
    ["remind me to call Cleo", true],
    ["mark the passport reminder as done", false],
    ["mark the passport reminder as done and remind me next week", true],
  ])("namesReminderCreation(%j) is %s", (text, expected) => {
    expect(namesReminderCreation(text)).toBe(expected)
  })
})
