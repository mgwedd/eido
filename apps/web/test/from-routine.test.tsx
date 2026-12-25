// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { QueueView } from "../components/queue-view"
import { sinceLast } from "../lib/queue/routine"
import { fromRoutines, landlord, preparedOf } from "./fixtures/from-routines"
import { press, ready, tick } from "./batch-gate-stub"
import { linksOf } from "./sections"
import { serveAnswers, settled, type Answers } from "./thing-gate"
import { waitUntil } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
const LANDLORD = [
  "Note to the landlord",
  "/?open=routines&routine=note-to-the-landlord",
]
const PLANTS = ["Water the plants", "/?open=routines&routine=water-the-plants"]

let container: HTMLElement
let root: Root
let answers: Answers
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date"],
    now: new Date("2027-01-01T17:00:00.000Z"),
  })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  answers = {
    "/api/gate/passkey/status": { enrolled: true, sessionExpiresAt: null },
    "/api/gate/approvals": { intents: fromRoutines },
    ...Object.fromEntries(
      fromRoutines.map((intent) => [
        `/api/gate/approvals/${intent.id}/nonce`,
        preparedOf(intent, sha256),
      ])
    ),
  }
  serveAnswers(answers)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const card = (id: string) => container.querySelector(`[id="card-${id}"]`)
const row = (id: string) =>
  container.querySelector(`[data-queue-row="${id}"]`)?.textContent

async function show(id?: string) {
  await settled(() => root.render(<QueueView initialId={id} />))
  await waitUntil(
    () => container.querySelector("article [data-mark]") !== null,
    "the approval was not read"
  )
}

test("an open approval names its routine, leads to it and says when the last one went", async () => {
  await show()
  const line = [...(card("note-1")?.querySelectorAll("p") ?? [])].find((p) =>
    p.textContent.startsWith("From your routine")
  )
  expect(line?.textContent).toBe(
    "From your routine Note to the landlord. The last one went on December 1, 2026."
  )
  expect(linksOf(line)).toEqual([LANDLORD])
  expect(card("note-1")?.textContent).toContain("Your routine asked, ")
  // The row above it does not say it again.
  expect(row("note-1")).not.toContain("routine")
})

test("a routine whose first change this is has no last one", async () => {
  await show("plants-2")
  expect(card("plants-2")?.textContent).toContain(
    "From your routine Water the plants."
  )
  expect(card("plants-2")?.textContent).not.toContain("The last one")
})

test("a change that is no longer what the last one was says so in place of when that went", async () => {
  const { id, name } = landlord
  answers["/api/gate/approvals/note-1/nonce"] = {
    ...preparedOf(fromRoutines[0], sha256),
    routine: { id, name, changed: true },
  }
  await show()
  const said = card("note-1")?.textContent
  expect(said).toContain(
    "From your routine Note to the landlord. You changed it since the last one went."
  )
  expect(said).not.toContain("The last one went")
})

test("a waiting row names its routine too", async () => {
  await show()
  expect(row("plants-2")).toMatch(
    /^Look at the fernsThings · Add a to-do · From your routine Water the plants, /
  )
})

test("the routine is named before the change is read, and by the gate's newest word after", async () => {
  answers["/api/gate/approvals/note-1/nonce"] = 503
  await settled(() => root.render(<QueueView />))
  expect(linksOf(card("note-1"))).toEqual([LANDLORD])
  const [note] = fromRoutines
  answers["/api/gate/approvals/note-1/nonce"] = {
    ...preparedOf(note, sha256),
    routine: { id: "note-to-the-landlord", name: "Rent note" },
  }
  await settled(() => press(container, "Try again"))
  await waitUntil(
    () => linksOf(card("note-1"))[0]?.[0] === "Rent note",
    "the name did not follow"
  )
})

test("two changes that read the same each keep the name of their routine when approved together", async () => {
  await show()
  await settled(() => press(container, "Approve several"))
  await settled(() => tick(container, "plants-2"))
  await settled(() => tick(container, "todo-3"))
  const offered = [...container.querySelectorAll("li")].map(
    (li) => li.textContent
  )
  expect(offered[1]).toContain("From your routine Water the plants")
  expect(offered[2]).toContain("From your routine Note to the landlord")
  await settled(() => press(container, "Review 2"))
  await waitUntil(() => ready(container, "Approve 2"), "the review never came")
  expect(
    [...container.querySelectorAll("article")].map((item) => linksOf(item))
  ).toEqual([[PLANTS], [LANDLORD]])
})

test("the year of the last one is said only when it is not this one", () => {
  const now = new Date("2026-12-24T12:00:00.000Z")
  const last = (at: string) => sinceLast({ id: "a", name: "A", last: at }, now)
  expect(last("2026-12-01T14:12:00.000Z")).toBe(
    "The last one went on December 1."
  )
  expect(last("2025-12-01T14:12:00.000Z")).toBe(
    "The last one went on December 1, 2025."
  )
})
