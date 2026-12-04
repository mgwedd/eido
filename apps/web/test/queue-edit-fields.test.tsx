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
        payload={payload}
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
const submit = () => click(button("Sign and approve"))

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

  test("Sign and approve stays disabled until something changes", () => {
    render(EVENT)
    expect(button("Sign and approve")?.hasAttribute("disabled")).toBe(true)
    click(control("All day"))
    expect(button("Sign and approve")?.hasAttribute("disabled")).toBe(false)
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
