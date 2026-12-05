import { afterEach, describe, expect, test, vi } from "vitest"
import type { EditField } from "../lib/queue/edit"
import { loadChoices, shownOptions } from "../lib/queue/edit-choices"

const CALENDAR: EditField = {
  key: "calendarId",
  label: "Calendar",
  type: "choice",
  source: "calendars",
  initial: "cal-home",
}
const LIST: EditField = {
  key: "listId",
  label: "List",
  type: "choice",
  source: "reminderLists",
  initial: "list-errands",
}
const FOLDER: EditField = {
  key: "toPath",
  label: "Folder",
  type: "choice",
  source: "folders",
  root: "notes",
  initial: "projects",
}

const TARGETS = {
  calendars: [
    { id: "cal-home", title: "Home" },
    { id: "cal-work", title: "Work" },
  ],
  reminderLists: [{ id: "list-errands", title: "Errands" }],
}

const requested: string[] = []

const urlOf = (input: RequestInfo | URL) =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url

function stub(response: () => Promise<Response>) {
  requested.length = 0
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      requested.push(urlOf(input))
      return response()
    })
  )
}
const answer = (status: number, body: unknown) => () =>
  Promise.resolve(new Response(JSON.stringify(body), { status }))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("loadChoices", () => {
  test("lists the calendars as id and title", async () => {
    stub(answer(200, TARGETS))
    expect(await loadChoices(CALENDAR, new AbortController().signal)).toEqual({
      status: "ready",
      truncated: false,
      options: [
        { value: "cal-home", label: "Home" },
        { value: "cal-work", label: "Work" },
      ],
    })
    expect(requested).toEqual(["/api/core/apple/targets"])
  })

  test("lists the reminder lists, not the calendars", async () => {
    stub(answer(200, TARGETS))
    expect(await loadChoices(LIST, new AbortController().signal)).toEqual({
      status: "ready",
      truncated: false,
      options: [{ value: "list-errands", label: "Errands" }],
    })
  })

  test("lists the root's folders after the top level, asking for that root only", async () => {
    stub(
      answer(200, {
        folders: ["archive", "archive/2026", "projects"],
        truncated: true,
      })
    )
    expect(await loadChoices(FOLDER, new AbortController().signal)).toEqual({
      status: "ready",
      truncated: true,
      options: [
        { value: "", label: "Top level" },
        { value: "archive", label: "archive" },
        { value: "archive/2026", label: "archive/2026" },
        { value: "projects", label: "projects" },
      ],
    })
    expect(requested).toEqual(["/api/core/files/folders?root=notes"])
  })

  test("encodes the root id in the query", async () => {
    stub(answer(200, { folders: [], truncated: false }))
    await loadChoices(
      { ...FOLDER, root: "my notes&more" },
      new AbortController().signal
    )
    expect(requested).toEqual([
      "/api/core/files/folders?root=my%20notes%26more",
    ])
  })

  test.each([
    ["a refusal", answer(503, { error: { code: "gate_unavailable" } })],
    ["a network failure", () => Promise.reject(new TypeError("network"))],
    ["a body that is not the schema's", answer(200, { calendars: "Home" })],
  ])("is an error on %s", async (_name, response) => {
    stub(response)
    expect(await loadChoices(CALENDAR, new AbortController().signal)).toEqual({
      status: "error",
    })
  })
})

describe("shownOptions", () => {
  const ready = (values: string[]) =>
    ({
      status: "ready",
      truncated: false,
      options: values.map((value) => ({ value, label: value.toUpperCase() })),
    }) as const

  test("shows the loaded options as they are when they hold the current value", () => {
    expect(shownOptions(CALENDAR, ready(["cal-home", "cal-work"]))).toEqual([
      { value: "cal-home", label: "CAL-HOME" },
      { value: "cal-work", label: "CAL-WORK" },
    ])
  })

  test("puts a current calendar the listing lacks first, so opening the form keeps it", () => {
    expect(shownOptions(CALENDAR, ready(["cal-work"]))).toEqual([
      { value: "cal-home", label: "Current calendar" },
      { value: "cal-work", label: "CAL-WORK" },
    ])
  })

  test("labels a current folder the listing lacks by its path", () => {
    expect(shownOptions(FOLDER, ready(["", "archive"]))[0]).toEqual({
      value: "projects",
      label: "projects",
    })
  })

  test.each([[{ status: "loading" }], [{ status: "error" }]] as const)(
    "offers only the current value while %j",
    (load) => {
      expect(shownOptions(LIST, load)).toEqual([
        { value: "list-errands", label: "Current list" },
      ])
    }
  )
})
