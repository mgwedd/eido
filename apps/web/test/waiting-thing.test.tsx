// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { QueueCountProvider, useQueueCount } from "../components/queue-count"
import WaitingCard from "../components/things/waiting"
import {
  OpenThingProvider,
  ThingTitleProvider,
  type ThingProps,
} from "../components/things/context"
import { forgetQueue } from "../lib/queue/api"
import type { PendingIntent } from "../lib/today"
import { press, ready, stubBatchGate } from "./batch-gate-stub"
import { batchQueue } from "./fixtures/queue-batch"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const signApproval = vi.hoisted(() => vi.fn())
vi.mock(
  "../lib/approval/sign",
  async (importOriginal: () => Promise<object>) => ({
    ...(await importOriginal()),
    signApproval,
  })
)

vi.mock("next/navigation", () => ({ usePathname: () => "/" }))

/** What the chip over the question box reads. */
function Count() {
  return <output>{JSON.stringify(useQueueCount())}</output>
}

let container: HTMLElement
let root: Root
const open = vi.fn()
const title = vi.fn()

beforeEach(() => {
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  open.mockReset()
  title.mockReset()
  signApproval.mockReset()
  vi.unstubAllGlobals()
})

async function step(action: () => void) {
  await act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const draw = (props: Partial<ThingProps>) =>
  step(() =>
    root.render(
      <OpenThingProvider value={open}>
        <ThingTitleProvider value={title}>
          <WaitingCard params={{}} size="card" {...props} />
        </ThingTitleProvider>
      </OpenThingProvider>
    )
  )

async function show(
  intents: readonly PendingIntent[],
  props: Partial<ThingProps> = {}
) {
  forgetQueue()
  stubBatchGate({ intents })
  await draw(props)
  await waitUntil(
    () => container.querySelector("article dl, [tabindex='-1']") !== null,
    "nothing was drawn"
  )
}

const rows = () =>
  [...container.querySelectorAll<HTMLElement>("[data-queue-row]")].map(
    (row) => [row.dataset["queueRow"], row.getAttribute("aria-expanded")]
  )
const row = (id: string) =>
  container.querySelector<HTMLElement>(`[data-queue-row="${id}"]`)

/** Seven to-dos and reminders whose payloads the stub knows by their first two ids. */
const many: PendingIntent[] = Array.from({ length: 7 }, (_, index) => ({
  id: index === 6 ? "todo-1" : `more-${String(index)}`,
  kind: "things.add_todo",
  tier: "approval",
  state: "pending",
  origin: "proactive",
  title: `To-do ${String(index)}`,
  createdAt: `2026-10-17T1${String(index)}:00:00.000Z`,
}))

describe(
  "Waiting for you, as a card",
  { timeout: WAITING_TEST_TIMEOUT_MS },
  () => {
    test("the title counts what waits, and says so when nothing does", async () => {
      await show(batchQueue)
      expect(title).toHaveBeenLastCalledWith("3 waiting for you")
      await show([], { params: { intent: "x" } })
      expect(title).toHaveBeenLastCalledWith("Nothing is waiting")
      expect(container.querySelectorAll("h1, h2")).toHaveLength(0)
    })

    test("the first is open; another row opens in its place and closes it", async () => {
      await show(batchQueue)
      expect(rows()).toEqual([
        ["todo-1", "true"],
        ["reminder-2", "false"],
        ["mail-3", "false"],
      ])
      await step(() => row("reminder-2")?.click())
      expect(rows()).toEqual([
        ["todo-1", "false"],
        ["reminder-2", "true"],
        ["mail-3", "false"],
      ])
      expect(container.querySelectorAll("article")).toHaveLength(1)
    })

    test("a press on the open row closes it in a card, not in full size", async () => {
      await show(batchQueue)
      await step(() => row("todo-1")?.click())
      expect(container.querySelector("article")).toBeNull()
      await show(batchQueue, { size: "full", params: { intent: "todo-1" } })
      await step(() => row("todo-1")?.click())
      expect(container.querySelector("article")).not.toBeNull()
      expect(row("todo-1")?.getAttribute("aria-disabled")).toBe("true")
    })

    test("the one a link names opens first, and another link to the same card opens its own", async () => {
      await show(batchQueue, { params: { intent: "reminder-2" } })
      expect(container.querySelector("article")?.id).toBe("card-reminder-2")
      await show(batchQueue, { params: { intent: "mail-3" } })
      expect(container.querySelector("article")?.id).toBe("card-mail-3")
    })

    test("a link to one that is decided says so and opens what happened to it", async () => {
      await show(batchQueue, { params: { intent: "gone-9" } })
      expect(container.textContent).toContain("That one is no longer waiting.")
      await step(() => press(container, "What happened"))
      expect(open).toHaveBeenCalledWith("done", { intent: "gone-9" })
    })

    test("a card shows five and the open one, and opens the rest full size", async () => {
      await show(many, { params: { intent: "todo-1" } })
      expect(rows().map(([id]) => id)).toEqual([
        "more-0",
        "more-1",
        "more-2",
        "more-3",
        "more-4",
        "todo-1",
      ])
      await step(() => press(container, "1 more"))
      expect(open).toHaveBeenCalledWith(
        "waiting",
        { intent: "todo-1" },
        { full: true }
      )
      await show(many, { size: "full" })
      expect(rows()).toHaveLength(7)
      expect(container.textContent).not.toContain("1 more")
    })

    test("what waits behind the newest the gate lists is counted, and said full size", async () => {
      stubBatchGate({ intents: many, total: 640 })
      await draw({})
      await waitUntil(() => rows().length === 5, "nothing was drawn")
      expect(title).toHaveBeenLastCalledWith("640 waiting for you")
      expect(ready(container, "635 more")).toBe(true)
      await draw({ size: "full", params: { intent: "todo-1" } })
      await waitUntil(() => rows().length === 7, "nothing was drawn")
      expect(container.textContent).toContain("These are the newest 7 of 640.")
      expect(ready(container, "more")).toBe(false)
      signApproval.mockResolvedValue({
        ok: true,
        value: { intentId: "todo-1", state: "approved", execution: "executed" },
      })
      await waitUntil(() => ready(container, "Add to-do"), "never ready")
      await step(() => press(container, "Add to-do"))
      expect(title).toHaveBeenLastCalledWith("639 waiting for you")
    })

    test("a decided one keeps its place with what happened, and only the newest shows its line", async () => {
      signApproval.mockResolvedValue({
        ok: true,
        value: { intentId: "x", state: "approved", execution: "executed" },
      })
      await show(batchQueue)
      await waitUntil(() => ready(container, "Add to-do"), "never ready")
      await step(() => press(container, "Add to-do"))
      const list = () =>
        [...container.querySelectorAll("ul > li")].map(
          (item) =>
            item.querySelector<HTMLElement>("[data-decided]")?.dataset[
              "decided"
            ] ??
            item.querySelector<HTMLElement>("[data-queue-row]")?.dataset[
              "queueRow"
            ]
        )
      expect(list().filter((id) => id !== undefined)).toEqual([
        "todo-1",
        "reminder-2",
        "mail-3",
      ])
      expect(title).toHaveBeenLastCalledWith("2 waiting for you")
      expect(container.querySelector("article")?.id).toBe("card-reminder-2")
      await waitUntil(() => ready(container, "Add reminder"), "never ready")
      await step(() => press(container, "Add reminder"))
      const decided = [...container.querySelectorAll("[data-decided]")]
      expect(decided.map((item) => item.textContent)).toEqual([
        expect.stringMatching(/^Call the plumberAdded, \d/),
        expect.stringMatching(/^Buy stampsAdded, \d.*YouReminders$/),
      ])
      expect(
        decided.map((item) => item.querySelector("[role=status]") !== null)
      ).toEqual([false, true])
    })

    test("a decision counts what waits again", async () => {
      signApproval.mockResolvedValue({ ok: true, value: {} })
      stubBatchGate({ intents: batchQueue })
      await step(() =>
        root.render(
          <QueueCountProvider>
            <Count />
            <WaitingCard params={{}} size="card" />
          </QueueCountProvider>
        )
      )
      const count = () => container.querySelector("output")?.textContent
      await waitUntil(() => ready(container, "Add to-do"), "never ready")
      expect(count()).toBe('{"status":"ready","count":3}')
      stubBatchGate({ intents: batchQueue.slice(1) })
      await step(() => press(container, "Add to-do"))
      await waitUntil(
        () => count() === '{"status":"ready","count":2}',
        "the count is as before the decision"
      )
    })

    test("turning down a change to the owner's own things says nothing changed", async () => {
      const gate = stubBatchGate({ intents: batchQueue })
      const reply = gate.getMockImplementation()
      gate.mockImplementation((url: string) =>
        url.endsWith("/decision")
          ? Promise.resolve(
              Response.json({ intentId: "todo-1", state: "rejected" })
            )
          : (reply?.(url) ?? Promise.reject(new Error("no reply")))
      )
      await draw({})
      await waitUntil(() => ready(container, "Turn down"), "never ready")
      await step(() => press(container, "Turn down"))
      await step(() =>
        [...document.querySelectorAll("button")]
          .find((button) => button.textContent === "No reason")
          ?.click()
      )
      expect(container.querySelector("[data-decided]")?.textContent).toBe(
        "Call the plumberTurned down. Nothing changed."
      )
      expect(
        container
          .querySelector("[data-decided] [data-mark]")
          ?.getAttribute("data-mark")
      ).toBe("stopped")
    })
  }
)
