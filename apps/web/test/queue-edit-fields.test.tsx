// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, test, vi } from "vitest"
import { QueueEditForm } from "../components/queue-edit-sheet"
import { buildEditedIntent } from "../lib/queue/edit"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
const submitted: Record<string, string>[] = []

function render(payload: string) {
  submitted.length = 0
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => {
    root.render(
      <QueueEditForm
        intentId="intent-a"
        kind="email.send"
        payload={payload}
        strength="passkey"
        busy={false}
        refusal={null}
        onSubmit={(values) => submitted.push(values)}
        onCancel={() => undefined}
      />
    )
  })
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  vi.unstubAllEnvs()
  document.body.innerHTML = ""
})

const label = (text: string) =>
  [...document.querySelectorAll("label")].find((l) =>
    l.textContent?.startsWith(text)
  )
const control = (text: string) =>
  document.getElementById(label(text)?.getAttribute("for") ?? "missing")
const button = (text: string) =>
  [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith(text)
  )
const byLabel = (text: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${text}"]`)

function setValue(input: Element | null, value: string) {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value)
    input?.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
const click = (element: Element | null | undefined) =>
  act(() => {
    ;(element as HTMLElement | null | undefined)?.click()
  })
const submitButton = () =>
  document.querySelector<HTMLButtonElement>('button[type="submit"]')
const submit = () => click(submitButton())

const EVENT = JSON.stringify({
  kind: "apple.event_create",
  args: {
    title: "Dentist",
    start: "2026-11-01T14:00:00Z",
    end: "2026-11-01T15:00:00Z",
    allDay: false,
  },
})

const TODO = JSON.stringify({
  kind: "things.add_todo",
  args: { title: "Pay rent", tags: ["home"] },
})

test("the action is no invitation any more once its guests are taken off", () => {
  render(
    JSON.stringify({
      kind: "calendar.create",
      args: {
        entity: "home",
        title: "Lunch",
        start: "2026-11-01T12:00:00Z",
        end: "2026-11-01T13:00:00Z",
        allDay: false,
        guests: ["dana@example.invalid"],
      },
    })
  )
  expect(submitButton()?.textContent).toBe("Add and invite with passkey")
  setValue(control("Attendees"), "")
  expect(submitButton()?.textContent).toBe("Add with passkey")
})

describe("All day switch", () => {
  test("turning it on changes Starts and Ends to date pickers and submits the switch", () => {
    vi.stubEnv("TZ", "UTC")
    render(EVENT)
    expect(control("Starts")?.getAttribute("type")).toBe("datetime-local")
    click(control("All day"))
    expect(control("Starts")?.getAttribute("type")).toBe("date")
    expect((control("Starts") as HTMLInputElement).value).toBe("2026-11-01")
    submit()
    expect(submitted).toHaveLength(1)
    expect(buildEditedIntent(EVENT, submitted[0] ?? {})).toEqual({
      kind: "apple.event_create",
      args: {
        title: "Dentist",
        start: "2026-11-01T00:00:00+00:00",
        end: "2026-11-01T00:00:00+00:00",
        allDay: true,
      },
    })
  })

  test("the action stays disabled until something changes", () => {
    render(EVENT)
    expect(submitButton()?.hasAttribute("disabled")).toBe(true)
    click(control("All day"))
    expect(submitButton()?.hasAttribute("disabled")).toBe(false)
  })

  test("a date picked while All day is on is kept as that date", () => {
    vi.stubEnv("TZ", "UTC")
    render(EVENT)
    click(control("All day"))
    setValue(control("Ends"), "2026-11-04")
    submit()
    expect(buildEditedIntent(EVENT, submitted[0] ?? {})).toMatchObject({
      args: { end: "2026-11-04T00:00:00+00:00" },
    })
  })
})

describe("When", () => {
  test("Today submits 'today'", () => {
    render(TODO)
    click(button("Today"))
    submit()
    expect(buildEditedIntent(TODO, submitted[0] ?? {})).toMatchObject({
      args: { when: "today" },
    })
  })

  test("Pick a date shows a date field whose value is submitted", () => {
    render(TODO)
    expect(document.querySelector('input[aria-label="When date"]')).toBeNull()
    click(button("Pick a date"))
    const date = document.querySelector('input[aria-label="When date"]')
    expect(date?.getAttribute("type")).toBe("date")
    setValue(date, "2026-12-24")
    submit()
    expect(buildEditedIntent(TODO, submitted[0] ?? {})).toMatchObject({
      args: { when: "2026-12-24" },
    })
  })

  test("a date already on the card is shown in the date field", () => {
    render(
      JSON.stringify({
        kind: "things.schedule_todo",
        args: { id: "t-1", when: "2026-12-05" },
      })
    )
    expect(
      (
        document.querySelector(
          'input[aria-label="When date"]'
        ) as HTMLInputElement
      ).value
    ).toBe("2026-12-05")
  })
})

describe("When: This evening and Someday", () => {
  const selected = () =>
    [...document.querySelectorAll('button[aria-pressed="true"]')].map(
      (b) => b.textContent
    )

  test("This evening submits 'evening' for a to-do being added", () => {
    render(TODO)
    click(button("This evening"))
    expect(selected()).toEqual(["This evening"])
    submit()
    expect(buildEditedIntent(TODO, submitted[0] ?? {})).toMatchObject({
      args: { when: "evening" },
    })
  })

  test("Someday submits 'someday' and replaces an earlier choice", () => {
    render(TODO)
    click(button("Today"))
    click(button("Someday"))
    expect(selected()).toEqual(["Someday"])
    submit()
    expect(buildEditedIntent(TODO, submitted[0] ?? {})).toMatchObject({
      args: { when: "someday" },
    })
  })

  test("a project being added offers This evening too", () => {
    render(JSON.stringify({ kind: "things.add_project", args: { title: "x" } }))
    expect(button("This evening")).toBeDefined()
  })

  test("scheduling or updating an existing to-do offers Someday but not This evening", () => {
    for (const kind of ["things.schedule_todo", "things.update_todo"]) {
      render(JSON.stringify({ kind, args: { id: "t-1", when: "today" } }))
      expect(button("Someday")).toBeDefined()
      expect(button("This evening")).toBeUndefined()
      document.body.innerHTML = ""
    }
  })

  test("a card that already says someday shows it selected", () => {
    render(
      JSON.stringify({
        kind: "things.add_todo",
        args: { title: "x", when: "someday" },
      })
    )
    expect(selected()).toEqual(["Someday"])
  })
})

describe("Checklist", () => {
  const items = () =>
    [...document.querySelectorAll('input[aria-label^="Checklist item"]')].map(
      (input) => (input as HTMLInputElement).value
    )
  const LIST = JSON.stringify({
    kind: "things.add_todo",
    args: { title: "Trip", checklist: ["passport", "chargers"] },
  })

  test("each item on the card is its own field, numbered", () => {
    render(LIST)
    expect(items()).toEqual(["passport", "chargers"])
    expect(
      document.querySelector('input[aria-label="Checklist item 2"]')
    ).not.toBeNull()
    expect(byLabel("Remove item 2")).not.toBeNull()
  })

  test("a to-do with no checklist shows only Add item", () => {
    render(TODO)
    expect(items()).toEqual([])
    expect(button("Add item")).toBeDefined()
  })

  test("Add item adds a field; the typed text is submitted as a checklist item", () => {
    render(TODO)
    click(button("Add item"))
    setValue(
      document.querySelector('input[aria-label="Checklist item 1"]'),
      "tickets"
    )
    click(button("Add item"))
    setValue(
      document.querySelector('input[aria-label="Checklist item 2"]'),
      "  visa "
    )
    submit()
    expect(buildEditedIntent(TODO, submitted[0] ?? {})).toMatchObject({
      args: { checklist: ["tickets", "visa"] },
    })
  })

  test("an empty item is not submitted", () => {
    render(LIST)
    click(button("Add item"))
    click(byLabel("Remove item 1"))
    expect(items()).toEqual(["chargers", ""])
    submit()
    expect(buildEditedIntent(LIST, submitted[0] ?? {})).toMatchObject({
      args: { checklist: ["chargers"] },
    })
  })

  test("removing an item submits the rest in order", () => {
    render(LIST)
    click(byLabel("Remove item 1"))
    expect(items()).toEqual(["chargers"])
    submit()
    expect(buildEditedIntent(LIST, submitted[0] ?? {})).toMatchObject({
      args: { checklist: ["chargers"] },
    })
  })

  test("removing every item takes the checklist out of the request", () => {
    render(LIST)
    click(byLabel("Remove item 2"))
    click(byLabel("Remove item 1"))
    submit()
    expect(buildEditedIntent(LIST, submitted[0] ?? {})?.args).toEqual({
      title: "Trip",
    })
  })

  test("adding an empty row alone does not count as an edit", () => {
    render(LIST)
    click(button("Add item"))
    expect(submitButton()?.hasAttribute("disabled")).toBe(true)
  })
})

describe("Tags", () => {
  const chips = () =>
    [...document.querySelectorAll('ul[aria-label="Tags"] li')].map((li) =>
      li.textContent?.trim()
    )

  test("each tag on the card is a chip with a remove button", () => {
    render(TODO)
    expect(chips()).toEqual(["home"])
    expect(byLabel("Remove tag home")).not.toBeNull()
  })

  test("Add tag adds the typed tags, ignoring repeats", () => {
    render(TODO)
    setValue(control("Tags"), "money, home")
    click(button("Add tag"))
    expect(chips()).toEqual(["home", "money"])
    expect((control("Tags") as HTMLInputElement).value).toBe("")
    submit()
    expect(buildEditedIntent(TODO, submitted[0] ?? {})).toMatchObject({
      args: { tags: ["home", "money"] },
    })
  })

  test("Enter in the tag field adds the tag and does not submit the form", () => {
    render(TODO)
    const input = control("Tags")
    setValue(input, "money")
    act(() => {
      input?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    })
    expect(chips()).toEqual(["home", "money"])
    expect(submitted).toEqual([])
  })

  test("removing the last tag submits an empty list", () => {
    render(TODO)
    click(byLabel("Remove tag home"))
    expect(chips()).toEqual([])
    submit()
    expect(buildEditedIntent(TODO, submitted[0] ?? {})).toMatchObject({
      args: { tags: [] },
    })
  })

  test("Add tag is disabled while the field is empty", () => {
    render(TODO)
    expect(button("Add tag")?.hasAttribute("disabled")).toBe(true)
  })
})

describe("text fields of the new kinds", () => {
  test("an edited File name keeps the folder when submitted", () => {
    const create = JSON.stringify({
      kind: "file.create",
      args: { path: "notes/plan.md", content: "Lorem" },
    })
    render(create)
    setValue(control("File name"), "plan-2.md")
    submit()
    expect(buildEditedIntent(create, submitted[0] ?? {})).toEqual({
      kind: "file.create",
      args: { path: "notes/plan-2.md", content: "Lorem" },
    })
  })

  test("a Deadline is a date picker", () => {
    render(TODO)
    expect(control("Deadline")?.getAttribute("type")).toBe("date")
  })
})
