// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { CoreApiThingsTodos } from "@eido/schemas"
import { QueueView } from "../components/queue-view"
import type { PendingIntent } from "../lib/today"
import { hashOf, press } from "./batch-gate-stub"
import { batchPrepared, batchQueue } from "./fixtures/queue-batch"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string
    children: React.ReactNode
  }) => <a href={href}>{children}</a>,
}))

const signApproval = vi.hoisted(() => vi.fn())
vi.mock(
  "../lib/approval/sign",
  async (importOriginal: () => Promise<object>) => ({
    ...(await importOriginal()),
    signApproval,
    tapApproval: signApproval,
  })
)

const [todo, reminder, mail] = batchQueue as [
  PendingIntent,
  PendingIntent,
  PendingIntent,
]

let container: HTMLElement
let root: Root
/** What the gate answers to the list, replaced by each test as the world changes. */
let list: () => Promise<Response>
let listReads = 0
let named: CoreApiThingsTodos = { todos: [] }
let clock = 0

const holds = (...intents: PendingIntent[]) => {
  list = () => Promise.resolve(Response.json({ intents }))
}

beforeEach(() => {
  clock = Date.now()
  vi.spyOn(Date, "now").mockImplementation(() => clock)
  listReads = 0
  named = { todos: [] }
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.endsWith("/approvals")) {
        listReads += 1
        return list()
      }
      if (url.includes("/things/todos"))
        return Promise.resolve(Response.json(named))
      const id = /\/approvals\/([^/]+)\/nonce$/.exec(url)?.[1]
      return Promise.resolve(
        id === undefined
          ? new Response(null, { status: 404 })
          : Response.json(batchPrepared(id, hashOf(id)))
      )
    })
  )
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  signApproval.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function step(action: () => void) {
  await act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** The card's approve button, whether it takes the passkey or a tap. */
const approve = () =>
  container.querySelector<HTMLButtonElement>("article button[data-strength]")
const pressApprove = () => step(() => approve()?.click())

async function open() {
  await step(() => root.render(<QueueView />))
  await waitUntil(
    () => approve()?.disabled === false,
    "the card never became ready"
  )
}

/** The owner was away for a minute. */
const comeBack = () =>
  step(() => {
    clock += 60_000
    window.dispatchEvent(new Event("focus"))
  })

const rows = () =>
  [...container.querySelectorAll("[data-queue-row]")].map((row) =>
    row.getAttribute("data-queue-row")
  )
const skip = () => {
  container.querySelector("article")?.focus()
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "s", bubbles: true })
  )
}
const openCard = () => container.querySelector("article")?.id

describe("The queue on return", { timeout: WAITING_TEST_TIMEOUT_MS }, () => {
  test("shows what waits now and keeps the card that was open, with no skeleton between", async () => {
    holds(reminder)
    await open()
    let answer: (response: Response) => void = () => undefined
    list = () => new Promise((resolve) => (answer = resolve))
    await comeBack()
    expect(rows()).toEqual(["reminder-2"])
    expect(container.textContent).not.toContain("Loading what waits")
    // An older proposal now stands first in the list.
    await step(() => answer(Response.json({ intents: [todo, reminder] })))
    expect(rows()).toEqual(["todo-1", "reminder-2"])
    expect(openCard()).toBe("card-reminder-2")
    expect(container.textContent).not.toContain("no longer waiting")
  })

  test("says so when the open card was decided elsewhere", async () => {
    holds(todo, reminder)
    await open()
    holds(reminder)
    await comeBack()
    expect(openCard()).toBe("card-reminder-2")
    expect(container.textContent).toContain("That one is no longer waiting.")
  })

  test("the card reached by the skip key stays open, also when it is pressed while the list is read", async () => {
    holds(todo, reminder, mail)
    await open()
    await step(skip)
    let answer: (response: Response) => void = () => undefined
    list = () => new Promise((resolve) => (answer = resolve))
    await comeBack()
    expect(openCard()).toBe("card-reminder-2")
    await waitUntil(() => {
      skip()
      return openCard() === "card-mail-3"
    }, "the skip key never went on")
    const older = { ...todo, id: "todo-0" }
    await step(() =>
      answer(Response.json({ intents: [older, todo, reminder, mail] }))
    )
    expect(openCard()).toBe("card-mail-3")
    expect(rows()).toEqual(["todo-0", "todo-1", "reminder-2", "mail-3"])
    holds(older, mail)
    await comeBack()
    expect(openCard()).toBe("card-mail-3")
    expect(rows()).toEqual(["todo-0", "mail-3"])
  })

  test("the card shown after a decision stays open", async () => {
    holds(todo, reminder, mail)
    signApproval.mockResolvedValue({ ok: true, value: {} })
    await open()
    await step(skip)
    await waitUntil(
      () => approve()?.disabled === false,
      "the next card never became ready"
    )
    await pressApprove()
    expect(openCard()).toBe("card-mail-3")
    expect(rows()).toEqual(["todo-1", "mail-3"])
    holds(todo, mail)
    await comeBack()
    expect(listReads).toBe(2)
    expect(openCard()).toBe("card-mail-3")
    expect(container.textContent).not.toContain("no longer waiting")
  })

  test("a read that fails leaves the cards on screen", async () => {
    holds(todo, reminder)
    await open()
    list = () => Promise.reject(new TypeError("network"))
    await comeBack()
    expect(listReads).toBe(2)
    expect(rows()).toEqual(["todo-1", "reminder-2"])
    expect(container.textContent).not.toContain(
      "Couldn't load what waits for you."
    )
  })

  test("a focus while the passkey sheet is up reads nothing, and the list is read after it", async () => {
    holds(reminder, mail)
    let answer: (result: unknown) => void = () => undefined
    signApproval.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await open()
    await pressApprove()
    await comeBack()
    expect(listReads).toBe(1)
    expect(container.textContent).toContain("Waiting for your passkey")
    await step(() =>
      answer({ ok: false, error: { code: "cancelled", message: "" } })
    )
    await comeBack()
    expect(listReads).toBe(2)
    expect(openCard()).toBe("card-reminder-2")
    expect(container.textContent).toContain("Cancelled.")
  })

  test("a list read before a decision cannot bring the decided card back", async () => {
    holds(todo, reminder)
    signApproval.mockResolvedValue({ ok: true, value: {} })
    await open()
    let answer: (response: Response) => void = () => undefined
    list = () => new Promise((resolve) => (answer = resolve))
    await comeBack()
    await pressApprove()
    expect(rows()).toEqual(["reminder-2"])
    await step(() => answer(Response.json({ intents: [todo, reminder] })))
    expect(rows()).toEqual(["reminder-2"])
  })

  test("a read that a cancelled passkey cut short is made again after it", async () => {
    holds(todo, reminder)
    let answer: (result: unknown) => void = () => undefined
    signApproval.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await open()
    list = () => new Promise(() => undefined)
    await comeBack()
    holds(todo, reminder, mail)
    await pressApprove()
    expect(listReads).toBe(2)
    await step(() =>
      answer({ ok: false, error: { code: "cancelled", message: "" } })
    )
    await waitUntil(() => rows().length === 3, "the list was never read again")
    expect(openCard()).toBe("card-todo-1")
  })

  test.each([
    ["choosing why to turn it down", "Turn down"],
    ["editing", "Edit"],
    ["choosing several", "Approve several"],
  ])("reads nothing while %s", async (_name, button) => {
    holds(todo, reminder)
    await open()
    await step(() => press(container, button))
    await comeBack()
    expect(listReads).toBe(1)
  })

  test("a to-do finished in Things meanwhile is said to be finished", async () => {
    holds({
      ...todo,
      kind: "things.complete_todo",
      title: undefined,
      thingsTodoId: "t1",
    })
    named = { todos: [{ id: "t1", title: "Water the ferns", status: "open" }] }
    await open()
    const row = () => container.querySelector("[data-queue-row]")?.textContent
    expect(row()).toContain("Water the ferns")
    named = {
      todos: [{ id: "t1", title: "Water the ferns", status: "completed" }],
    }
    await comeBack()
    expect(row()).toContain("Already completed in Things")
  })
})
