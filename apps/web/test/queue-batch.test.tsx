// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { InCard } from "./in-card"
import type { GatePrepareApproval } from "@eido/schemas"
import { QueueView } from "../components/queue-view"
import { OpenThingProvider } from "../components/things/context"
import { forgetQueue } from "../lib/queue/api"
import { hashOf, press, ready, stubBatchGate, tick } from "./batch-gate-stub"
import { batchQueue } from "./fixtures/queue-batch"
import { Shell } from "./thing-harness"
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

const signBatch = vi.hoisted(() => vi.fn())
vi.mock(
  "../lib/approval/batch",
  async (importOriginal: () => Promise<object>) => ({
    ...(await importOriginal()),
    signBatch,
  })
)

let container: HTMLElement
let root: Root
let fetchMock: ReturnType<typeof stubBatchGate>

beforeEach(async () => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  fetchMock = stubBatchGate()
  signBatch.mockReturnValue(new Promise(() => {}))
  act(() =>
    root.render(
      <InCard>
        <QueueView />
      </InCard>
    )
  )
  await until("Approve several")
  await step(() => press(container, "Approve several"))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  signBatch.mockReset()
  vi.unstubAllGlobals()
})

async function step(action: () => void) {
  await act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const until = (text: string) =>
  waitUntil(() => ready(container, text), `"${text}" never became ready`)

const prepareCalls = () =>
  fetchMock.mock.calls
    .map(([url]) => url)
    .filter((url) => url.endsWith("/nonce"))

async function review() {
  // The older one is ticked last: the batch must still go in queue order.
  await step(() => tick(container, "reminder-2"))
  await step(() => tick(container, "todo-1"))
  await step(() => press(container, "Review 2"))
  await until("Approve 2 with passkey")
}

describe("Queue batch approval", { timeout: WAITING_TEST_TIMEOUT_MS }, () => {
  test("is not offered when only one waiting proposal may be batched", async () => {
    forgetQueue()
    stubBatchGate({ intents: batchQueue.slice(1) })
    act(() => root.render(<QueueView key="one-eligible" />))
    await waitUntil(
      () => container.querySelector("article dl") !== null,
      "the queue never loaded"
    )
    expect(container.textContent).not.toContain("Approve several")
  })

  test("the focus goes on to the list to choose from, and back to what waits", async () => {
    const press2 = (label: string) =>
      step(() => {
        const button = [...container.querySelectorAll("button")].find(
          (one) => one.textContent === label
        )
        button?.focus()
        button?.click()
      })
    const focusOn = (there: () => boolean) =>
      waitUntil(there, "the focus never moved")
    const chooses = () =>
      document.activeElement?.textContent === "Choose 2 or more"
    await press2("Cancel")
    await until("Approve several")
    await focusOn(() => document.activeElement?.tagName === "ARTICLE")
    await press2("Approve several")
    await focusOn(chooses)
    await press2("Select all")
    await press2("Select none")
    // The button is off now, which a browser takes the focus from.
    await focusOn(chooses)
  })

  test("a proposal the gate did not mark cannot be ticked", async () => {
    await step(() => tick(container, "mail-3"))
    await step(() => tick(container, "todo-1"))
    expect(ready(container, "Review")).toBe(false)
    expect(container.textContent).toContain(
      "One at a time: goes to another person"
    )
  })

  test("Select none unticks what Select all ticked", async () => {
    await step(() => press(container, "Select all"))
    expect(ready(container, "Review 2")).toBe(true)
    await step(() => press(container, "Select none"))
    expect(ready(container, "Review")).toBe(false)
  })

  test("the review shows every field of every proposal before signing", async () => {
    await review()
    const cards = [...container.querySelectorAll("ol article")].map((card) => [
      ...[...card.querySelectorAll("dt, dd")].map((node) => node.textContent),
      ...[...card.querySelectorAll("section")].map((block) => [
        block.getAttribute("aria-label"),
        block.querySelector("[data-slot=long-text]")?.textContent,
      ]),
    ])
    expect(cards).toEqual([
      [
        "Title",
        "Call the plumber",
        "Tags",
        "home",
        ["Notes", "Ask about the deposit."],
      ],
      ["Title", "Buy stamps", "List", "Errands"],
    ])
    expect(
      [...container.querySelectorAll("ol article [data-slot=why]")].map(
        (why) => why.textContent
      )
    ).toEqual(Array(2).fill("You approve this kind of change yourself."))
    expect(signBatch).not.toHaveBeenCalled()
  })

  test("one that lapsed stops the review, by name, and nothing is approved", async () => {
    const gate = fetchMock.getMockImplementation()
    fetchMock.mockImplementation((url: string) =>
      url.endsWith("/todo-1/nonce")
        ? Promise.resolve(
            Response.json(
              { code: "lapsed", message: "It waited too long" },
              { status: 409 }
            )
          )
        : (gate?.(url) ?? Promise.reject(new Error("no gate")))
    )
    await step(() => press(container, "Select all"))
    await step(() => press(container, "Review 2"))
    await waitUntil(
      () => container.querySelector("[role=alert]") !== null,
      "nothing said why the review stopped"
    )
    expect(container.querySelector("[role=alert]")?.textContent).toBe(
      "Things · Add a to-do is no longer waiting, so nothing was approved yet."
    )
    expect(signBatch).not.toHaveBeenCalled()
  })

  test("signs exactly what was reviewed, in queue order", async () => {
    await review()
    await step(() => press(container, "Approve 2 with passkey"))
    const [items] = signBatch.mock.calls[0] as [GatePrepareApproval[]]
    expect(
      items.map(({ intentId, payloadHash, nonce }) => [
        intentId,
        payloadHash,
        nonce,
      ])
    ).toEqual([
      ["todo-1", hashOf("todo-1"), "a".repeat(43)],
      ["reminder-2", hashOf("reminder-2"), "b".repeat(43)],
    ])
  })

  test("Back keeps the selection and reviewing again prepares fresh nonces", async () => {
    await review()
    const before = prepareCalls().length
    await step(() => press(container, "Back"))
    await step(() => press(container, "Review 2"))
    await until("Approve 2 with passkey")
    expect(prepareCalls().slice(before)).toEqual([
      "/api/gate/approvals/todo-1/nonce",
      "/api/gate/approvals/reminder-2/nonce",
    ])
  })

  test("a long text folded in the review is said beside the button", async () => {
    const notes = Array.from({ length: 14 }, (_, n) => `Step ${String(n)}`)
    await step(() => press(container, "Cancel"))
    act(() => root.unmount())
    root = createRoot(container)
    stubBatchGate({
      payloads: {
        "todo-1": JSON.stringify({
          args: { notes: notes.join("\n"), title: "Call the plumber" },
          kind: "things.add_todo",
        }),
      },
    })
    act(() => root.render(<QueueView />))
    await until("Approve several")
    await step(() => press(container, "Approve several"))
    await review()
    expect(container.querySelector("[data-slot=not-shown]")?.textContent).toBe(
      "Not shown above: Notes, 6 more lines"
    )
    expect(container.textContent).not.toContain("Full size")
    await step(() => press(container, "Show all"))
    expect(container.querySelector("[data-slot=not-shown]")).toBeNull()
    expect(container.textContent).toContain("Step 13")
  })

  test("the results say what each one did, and go back to the list or to what eido did", async () => {
    const opened = vi.fn()
    signBatch.mockResolvedValue({
      status: "approved",
      result: {
        state: "approved",
        nudge: false,
        items: [
          { intentId: "todo-1", execution: "executed" },
          { intentId: "reminder-2", execution: "running" },
        ],
      },
    })
    act(() =>
      root.render(
        <OpenThingProvider value={opened}>
          <QueueView key="results" />
        </OpenThingProvider>
      )
    )
    await until("Approve several")
    await step(() => press(container, "Approve several"))
    await review()
    await step(() => press(container, "Approve 2 with passkey"))
    expect(
      [...container.querySelectorAll("[data-execution]")].map(
        (row) => row.textContent
      )
    ).toEqual([
      "Call the plumberDone.",
      "Buy stampsStill running. What eido did says how it ends.",
    ])
    await step(() => press(container, "What eido did"))
    expect(opened).toHaveBeenCalledWith("done")
    await step(() => press(container, "Back to the list"))
    await until("Approve several")
  })
})

describe("What waits, once several are approved", () => {
  const show = (key: string) => {
    act(() =>
      root.render(
        <Shell>
          <QueueView key={key} />
        </Shell>
      )
    )
    return until("Approve several")
  }
  const title = () => container.querySelector("h2")?.textContent

  test(
    "is counted again at once, before the owner goes back to the list",
    async () => {
      signBatch.mockResolvedValue({
        status: "approved",
        result: {
          state: "approved",
          nudge: false,
          items: [
            { intentId: "todo-1", execution: "executed" },
            { intentId: "reminder-2", execution: "executed" },
          ],
        },
      })
      await show("counted")
      expect(title()).toBe("3 waiting for you")
      await step(() => press(container, "Approve several"))
      await review()
      await step(() => press(container, "Approve 2 with passkey"))
      expect(title()).toBe("1 waiting for you")
      expect(container.textContent).toContain("Back to the list")
      // The rows keep the names they were approved under.
      expect(
        [...container.querySelectorAll("[data-execution] bdi")].map(
          (name) => name.textContent
        )
      ).toEqual(["Call the plumber", "Buy stamps"])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "is read again when the answer never came",
    async () => {
      signBatch.mockResolvedValue({ status: "unconfirmed" })
      await show("unconfirmed")
      await step(() => press(container, "Approve several"))
      await review()
      const reads = () =>
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/approvals"))
          .length
      const before = reads()
      await step(() => press(container, "Approve 2 with passkey"))
      expect(reads()).toBe(before + 1)
    },
    WAITING_TEST_TIMEOUT_MS
  )
})

describe("A batch that needs no passkey", () => {
  const todos = ["todo-1", "todo-4", "todo-5"]
  const titled = (title: string) =>
    JSON.stringify({ args: { title }, kind: "things.add_todo" })

  test(
    "goes with one tap or not at all, and names the one the gate refuses",
    async () => {
      const [todo] = batchQueue
      if (todo === undefined) throw new Error("no to-do")
      forgetQueue()
      fetchMock = stubBatchGate({
        intents: todos.map((id) => ({ ...todo, id })),
        payloads: {
          "todo-1": titled("Call the plumber"),
          "todo-4": titled("Buy rope"),
          "todo-5": titled("Paint the hatch"),
        },
        refusesTap: "todo-4",
      })
      act(() => root.render(<QueueView key="taps" />))
      await until("Approve several")
      await step(() => press(container, "Approve several"))
      await step(() => press(container, "Select all"))
      await step(() => press(container, "Review 3"))
      await until("Approve 3")
      expect(container.textContent).not.toContain("with passkey")
      await step(() => press(container, "Approve 3"))
      await waitUntil(
        () => container.querySelector('[role="alert"]') !== null,
        "no answer came"
      )
      expect(
        fetchMock.mock.calls
          .map(([url]) => url)
          .filter((url) => url.endsWith("/tap"))
      ).toEqual(["/api/gate/intents/tap"])
      expect(signBatch).not.toHaveBeenCalled()
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        "Buy rope has to be approved on its own, so nothing was approved yet."
      )
    },
    WAITING_TEST_TIMEOUT_MS
  )
})
