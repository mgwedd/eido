// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import {
  PasswordNoticeOnDay,
  PasswordRemindersOff,
} from "../components/password-notice"
import { passwordNotice } from "./fixtures/access"
import { json, stubOwnerGate, type GateCall } from "./owner-gate"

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

const PATH = "/api/core/password-notice"
let container: HTMLElement
let root: Root
beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
async function show(element: React.ReactNode) {
  act(() => root.render(element))
  await settle()
}
async function press(name: string) {
  const button = [...container.querySelectorAll("button")].find(
    (one) => one.textContent === name
  )
  if (button === undefined) throw new Error(`no button ${name}`)
  act(() => button.click())
  await settle()
}
const sent = (calls: readonly GateCall[]) =>
  calls.filter((call) => call.method === "POST").map((call) => call.body)

test("it is one line for everything found, with a way to each item and never the password", async () => {
  stubOwnerGate({
    [PATH]: json(
      200,
      passwordNotice({
        count: 3,
        items: [
          {
            documentId: "doc/1",
            source: "gmail",
            title: "Garden papers",
            acts: ["trash"],
          },
          {
            documentId: "doc-2",
            source: "messages",
            occurredAt: "2030-01-06T09:00:00.000Z",
            acts: [],
          },
          { documentId: "doc-3", source: "things", title: "", acts: [] },
        ],
      })
    ),
  })
  await show(<PasswordNoticeOnDay />)
  expect(container.querySelector("h3")?.textContent).toBe(
    "A password is written down in 3 items"
  )
  expect(
    [...container.querySelectorAll("a")].map((link) => [
      link.getAttribute("href"),
      link.textContent,
    ])
  ).toEqual([
    ["/?open=passwords&id=doc%2F1", "Garden papers"],
    ["/?open=passwords&id=doc-2", "Messages · Jan 6"],
    ["/?open=passwords&id=doc-3", "Things"],
  ])
  expect(container.textContent).toContain(
    "A password manager is a safer place for it."
  )
})

test.each([
  ["Got it", "seen", passwordNotice({ count: 0, items: [] })],
  ["Don’t remind me", "off", passwordNotice({ off: true })],
])("%s puts it away", async (name, answer, after) => {
  const calls = stubOwnerGate({
    [PATH]: ({ method }) =>
      json(200, method === "POST" ? after : passwordNotice()),
  })
  await show(<PasswordNoticeOnDay />)
  await press(name)
  expect(sent(calls)).toEqual([{ answer }])
  expect(container.textContent).toBe("")
})

test("an answer that was not saved leaves it there, and says so", async () => {
  stubOwnerGate({
    [PATH]: ({ method }) =>
      method === "POST" ? json(500, {}) : json(200, passwordNotice()),
  })
  await show(<PasswordNoticeOnDay />)
  await press("Got it")
  expect(container.querySelector("[role=alert]")?.textContent).toBe(
    "That was not saved. Try again."
  )
  expect(container.querySelector("h3")).not.toBeNull()
})

test("nothing shows when nothing was found, or core has no answer", async () => {
  stubOwnerGate({ [PATH]: json(200, passwordNotice({ count: 0, items: [] })) })
  await show(<PasswordNoticeOnDay />)
  expect(container.textContent).toBe("")
  stubOwnerGate({ [PATH]: json(404, {}) })
  await show(<PasswordNoticeOnDay key="again" />)
  expect(container.textContent).toBe("")
})

test("turned off, it can be turned on again", async () => {
  const calls = stubOwnerGate({
    [PATH]: ({ method }) =>
      json(200, passwordNotice({ off: method !== "POST" })),
  })
  await show(<PasswordRemindersOff />)
  await press("Turn on")
  expect(sent(calls)).toEqual([{ answer: "on" }])
  expect(container.textContent).toBe("")
})

test("a read that was under way does not undo an answer", async () => {
  let answerLate: (response: Response) => void = () => undefined
  const late = new Promise<Response>((resolve) => {
    answerLate = resolve
  })
  let reads = 0
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
    init.method === "POST"
      ? Promise.resolve(json(200, passwordNotice()))
      : reads++ === 0
        ? Promise.resolve(json(200, passwordNotice({ off: true })))
        : late
  )
  await show(<PasswordRemindersOff />)
  // Long enough away for a return to read again.
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000)
  act(() => void window.dispatchEvent(new Event("focus")))
  now.mockRestore()
  await settle()
  expect(reads).toBe(2)
  await press("Turn on")
  answerLate(json(200, passwordNotice({ off: true })))
  await settle()
  expect(container.textContent).toBe("")
})
