// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { CoreApiThingsTodos } from "@eido/schemas"
import { QueueView } from "../components/queue-view"
import { press, ready } from "./batch-gate-stub"
import {
  TODO_PAYLOADS,
  namedTodos,
  todoEdit,
  todoPrepared,
  todoQueue,
} from "./fixtures/queue-todos"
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

function stub(named: CoreApiThingsTodos | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/things/todos"))
        return Promise.resolve(
          named ? Response.json(named) : new Response(null, { status: 503 })
        )
      if (url.endsWith("/approvals"))
        return Promise.resolve(
          Response.json({ intents: [...todoQueue, todoEdit] })
        )
      const id = /\/approvals\/([^/]+)\/nonce$/.exec(url)?.[1]
      return Promise.resolve(
        id === undefined
          ? new Response(null, { status: 404 })
          : Response.json(
              todoPrepared(
                id,
                createHash("sha256")
                  .update(TODO_PAYLOADS[id] ?? "")
                  .digest("hex")
              )
            )
      )
    })
  )
}

async function step(action: () => void) {
  await act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function open(
  initialId?: string,
  named: CoreApiThingsTodos | null = namedTodos
) {
  stub(named)
  await step(() => root.render(<QueueView initialId={initialId} />))
  await waitUntil(
    () => container.querySelector("article dl") !== null,
    "the card never loaded"
  )
}

const card = () => container.querySelector("article")?.textContent ?? ""

/** The card's action buttons, in the order they stand, with the one styled as the main action. */
function actions() {
  const buttons = [
    ...container.querySelectorAll<HTMLElement>(
      'article [data-slot="item-actions"] button'
    ),
  ]
  return {
    order: buttons.map((b) => b.textContent),
    main: buttons
      .filter((b) => b.classList.contains("bg-primary"))
      .map((b) => b.textContent),
  }
}

describe(
  "To-dos named by Things in the queue",
  { timeout: WAITING_TEST_TIMEOUT_MS },
  () => {
    test("the card names the to-do beside its id, apart from what is signed", async () => {
      await open("plan-2")
      expect(container.querySelector("article dd")?.textContent).toBe(
        "todo-binsTake the bins outIts name in Things now · not part of what you sign"
      )
      expect(card()).toContain("Mon, Jan 6, 2020This date has passed")
      expect(card()).not.toContain("Already")
      expect(actions().main[0]).toContain("Approve")
    })

    test("a to-do already completed says so and makes Reject the main button", async () => {
      await open("done-1")
      expect(card()).toContain(
        "Already completed in Things. Reject clears this card and changes nothing."
      )
      expect(actions().main).toHaveLength(1)
      expect(actions().main[0]).toContain("Reject")
      expect(actions().order[0]).toContain("Reject")
    })

    test.each([
      ["open", "Approve"],
      ["completed", "Approve"],
      ["gone", "Reject"],
    ] as const)(
      "an edit of a to-do that is %s in Things leads with %s",
      async (status, main) => {
        await open("edit-3", {
          todos: [{ id: "todo-hedge", title: "Trim the hedge", status }],
        })
        expect(actions().main).toHaveLength(1)
        expect(actions().main[0]).toContain(main)
      }
    )

    test("with no answer from core the card shows the id alone", async () => {
      await open("done-1", null)
      expect(container.querySelector("article dd")?.textContent).toBe(
        "todo-ferns"
      )
      expect(actions().main[0]).toContain("Approve")
    })

    test("a link to a proposal that is no longer waiting says so", async () => {
      await open("decided-long-ago")
      expect(container.textContent).toContain(
        "That request is no longer waiting. Showing the oldest one that is."
      )
      await step(() =>
        container
          .querySelector<HTMLElement>('[data-queue-row="plan-2"]')
          ?.click()
      )
      expect(container.textContent).not.toContain("no longer waiting")
    })

    test("the batch opens with nothing ticked, and Select all leaves out a finished to-do", async () => {
      await open()
      await step(() => press(container, "Approve several"))
      const ticked = () =>
        [
          ...container.querySelectorAll(
            '[data-batch-item][aria-checked="true"]'
          ),
        ].map((box) => box.getAttribute("data-batch-item"))
      expect(ticked()).toEqual([])
      await step(() => press(container, "Select all"))
      expect(ticked()).toEqual(["plan-2", "edit-3"])
      expect(container.textContent).toContain("Take the bins out")
      expect(container.textContent).toContain("Already completed in Things")
      expect(ready(container, "Review 2 selected")).toBe(true)
    })
  }
)
