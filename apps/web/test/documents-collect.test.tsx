// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { DocumentsCollect } from "../components/documents-collect"
import { stubCollectionsCore } from "./collections-harness"
import {
  LEASE_SHA,
  QUOTE_SHA,
  RECEIPT_SHA,
  ROOF_ID,
  TAXES_ID,
  THREAD_ID,
} from "./fixtures/collections"
import { button } from "./upload-harness"
import { waitUntil, WAITING_TEST_TIMEOUT_MS } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
const onOpenThread = vi.fn()

const THREE = [LEASE_SHA, RECEIPT_SHA, QUOTE_SHA]

/** A button by its label, or a choice card by its bold title (the card also carries a detail line). */
function find(container: HTMLElement, name: string): HTMLButtonElement {
  const card = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.querySelector("b")?.textContent === name
  )
  return card ?? button(container, name)
}

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  onOpenThread.mockClear()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

async function mount(sha256s: readonly string[] = THREE) {
  await act(async () => {
    root.render(
      <DocumentsCollect sha256s={sha256s} onOpenThread={onOpenThread} />
    )
    await Promise.resolve()
  })
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function type(value: string) {
  const input = container.querySelector<HTMLInputElement>(
    'input[aria-label="Collection name"]'
  )
  if (input === null) throw new Error("no name input")
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )
  await act(async () => {
    descriptor?.set?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
    await Promise.resolve()
  })
  return input
}

async function submit() {
  const form = container.querySelector("form")
  if (form === null) throw new Error("no form")
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const text = () => container.textContent ?? ""

const options = () =>
  Array.from(container.querySelectorAll<HTMLElement>('[role="option"]'))

const region = (role: "status" | "alert") =>
  container.querySelector(`[role="${role}"]`)?.textContent?.trim() ?? null

async function startPicker() {
  await click(find(container, "Add to a collection"))
  await waitUntil(() => options().length > 0, "collections did not load")
}

describe("DocumentsCollect choice", () => {
  test("counts the batch and offers the three choices", async () => {
    await mount()
    expect(text()).toContain("3 documents ready")
    for (const name of [
      "Store for later",
      "Start an Ask thread",
      "Add to a collection",
    ])
      expect(text()).toContain(name)
  })

  test("says document in the singular for a batch of one", async () => {
    await mount([LEASE_SHA])
    expect(text()).toContain("1 document ready")
  })

  test("Store for later confirms and Back to Documents dismisses the panel", async () => {
    const core = stubCollectionsCore()
    await mount()
    await click(find(container, "Store for later"))
    expect(region("status")).toBe("Stored 3 documents.")
    await click(button(container, "Back to Documents"))
    expect(container.innerHTML).toBe("")
    expect(core.calls).toEqual([])
  })
})

describe("DocumentsCollect start a thread", () => {
  test(
    "creates the collection, adds the documents, starts the thread and opens it",
    async () => {
      const core = stubCollectionsCore()
      await mount()
      await click(find(container, "Start an Ask thread"))
      await type("  Rental taxes  ")
      await click(button(container, "Start thread"))
      await waitUntil(
        () => onOpenThread.mock.calls.length > 0,
        "the thread did not open"
      )
      expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(THREAD_ID)
      expect(
        core.calls.map((call) => [call.method, call.url, call.body])
      ).toEqual([
        ["POST", "/api/core/collections", { name: "Rental taxes" }],
        [
          "PUT",
          `/api/core/collections/${TAXES_ID}/members`,
          { sha256s: THREE },
        ],
        [
          "POST",
          "/api/core/conversations",
          { collectionId: TAXES_ID, title: "Rental taxes" },
        ],
      ])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test("Start thread stays disabled until the name has a character", async () => {
    await mount()
    await click(find(container, "Start an Ask thread"))
    expect(button(container, "Start thread").disabled).toBe(true)
    await type("   ")
    expect(button(container, "Start thread").disabled).toBe(true)
    await type("Rental taxes")
    expect(button(container, "Start thread").disabled).toBe(false)
  })

  test("submitting a blank name sends nothing", async () => {
    const core = stubCollectionsCore()
    await mount()
    await click(find(container, "Start an Ask thread"))
    await type("  ")
    await submit()
    expect(core.calls).toEqual([])
  })

  test("Cancel returns to the choice", async () => {
    await mount()
    await click(find(container, "Start an Ask thread"))
    await click(button(container, "Cancel"))
    expect(text()).toContain("3 documents ready")
  })

  test("a taken name keeps what was typed, flags the field and clears when edited", async () => {
    stubCollectionsCore({ create: "taken" })
    await mount()
    await click(find(container, "Start an Ask thread"))
    await type("Rental taxes")
    await submit()
    const input = await type("Rental taxes")
    // Typing the same value again is no edit; the alert is still up.
    expect(region("alert")).toBe(
      "A collection named Rental taxes already exists."
    )
    expect(input.value).toBe("Rental taxes")
    expect(input.getAttribute("aria-invalid")).toBe("true")
    await type("Rental taxes 2026")
    expect(region("alert")).toBeNull()
    expect(
      container
        .querySelector('input[aria-label="Collection name"]')
        ?.getAttribute("aria-invalid")
    ).toBe("false")
  })

  test(
    "a failed add keeps the new collection, and Retry adds again without creating another",
    async () => {
      const core = stubCollectionsCore({ members: "fail" })
      await mount()
      await click(find(container, "Start an Ask thread"))
      await type("Rental taxes")
      await click(button(container, "Start thread"))
      await waitUntil(
        () => region("alert") !== null,
        "the error did not appear"
      )
      expect(region("alert")).toBe("Couldn't add documents. Nothing changed.")
      core.mode.members = "ok"
      await click(button(container, "Retry"))
      await waitUntil(
        () => onOpenThread.mock.calls.length > 0,
        "the thread did not open"
      )
      expect(
        core.calls.filter(
          (call) =>
            call.method === "POST" && call.url === "/api/core/collections"
        )
      ).toHaveLength(1)
      expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(THREAD_ID)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "a failed create offers Retry, which tries the create again",
    async () => {
      const core = stubCollectionsCore({ create: "fail" })
      await mount()
      await click(find(container, "Start an Ask thread"))
      await type("Rental taxes")
      await click(button(container, "Start thread"))
      await waitUntil(() => region("alert") !== null, "no error")
      core.mode.create = "created"
      await click(button(container, "Retry"))
      await waitUntil(
        () => onOpenThread.mock.calls.length > 0,
        "the thread did not open"
      )
      expect(
        core.calls.filter(
          (call) =>
            call.method === "POST" && call.url === "/api/core/collections"
        )
      ).toHaveLength(2)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "a failed thread start offers Retry, which starts it without adding to a second collection",
    async () => {
      const core = stubCollectionsCore({ thread: "fail" })
      await mount()
      await click(find(container, "Start an Ask thread"))
      await type("Rental taxes")
      await click(button(container, "Start thread"))
      await waitUntil(() => region("alert") !== null, "no error")
      expect(onOpenThread).not.toHaveBeenCalled()
      core.mode.thread = "ok"
      await click(button(container, "Retry"))
      await waitUntil(
        () => onOpenThread.mock.calls.length > 0,
        "the thread did not open"
      )
      expect(
        core.calls.filter((call) => call.url === "/api/core/collections")
      ).toHaveLength(1)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test("a thread that finishes after the panel went away is not opened", async () => {
    stubCollectionsCore({ members: "pending" })
    await mount()
    await click(find(container, "Start an Ask thread"))
    await type("Rental taxes")
    await click(button(container, "Start thread"))
    await act(async () => {
      root.unmount()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(onOpenThread).not.toHaveBeenCalled()
    root = createRoot(container)
  })
})

describe("DocumentsCollect add to a collection", () => {
  test("lists the collections with their size and date, none selected", async () => {
    stubCollectionsCore()
    await mount()
    await startPicker()
    expect(options().map((option) => option.textContent)).toEqual([
      "Rental taxes14 documents · Oct 12",
      "Roof repair1 document · Nov 3",
    ])
    expect(
      options().map((option) => option.getAttribute("aria-selected"))
    ).toEqual(["false", "false"])
    expect(button(container, "Add 3 documents").disabled).toBe(true)
  })

  test("shows a busy skeleton while the list loads", async () => {
    stubCollectionsCore({ list: "pending" })
    await mount()
    await click(find(container, "Add to a collection"))
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
    expect(container.querySelector('[role="listbox"]')).toBeNull()
  })

  test("a click selects one collection and Add posts to that one", async () => {
    const core = stubCollectionsCore()
    await mount()
    await startPicker()
    await click(options()[1]!)
    expect(
      options().map((option) => option.getAttribute("aria-selected"))
    ).toEqual(["false", "true"])
    await click(button(container, "Add 3 documents"))
    await waitUntil(() => region("status") !== null, "no outcome")
    expect(region("status")).toBe("Added 3 documents to Roof repair.")
    const open = Array.from(container.querySelectorAll("a")).find(
      (link) => link.textContent === "Open collection"
    )
    expect(open?.getAttribute("href")).toBe(
      `/documents/collections?collection=${ROOF_ID}`
    )
    const put = core.calls.find((call) => call.method === "PUT")
    expect(put).toEqual({
      method: "PUT",
      url: `/api/core/collections/${ROOF_ID}/members`,
      body: { sha256s: THREE },
    })
  })

  test("Enter and Space select with the keyboard", async () => {
    stubCollectionsCore()
    await mount()
    await startPicker()
    const press = async (target: HTMLElement, key: string) =>
      act(async () => {
        target.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
        )
        await Promise.resolve()
      })
    await press(options()[0]!, "Enter")
    expect(options()[0]!.getAttribute("aria-selected")).toBe("true")
    await press(options()[1]!, " ")
    expect(
      options().map((option) => option.getAttribute("aria-selected"))
    ).toEqual(["false", "true"])
    await press(options()[0]!, "a")
    expect(options()[1]!.getAttribute("aria-selected")).toBe("true")
  })

  test("a failed add shows the error and Retry adds again", async () => {
    const core = stubCollectionsCore({ members: "fail" })
    await mount()
    await startPicker()
    await click(options()[0]!)
    await click(button(container, "Add 3 documents"))
    await waitUntil(() => region("alert") !== null, "no error")
    expect(region("alert")).toBe("Couldn't add documents. Nothing changed.")
    core.mode.members = "ok"
    await click(button(container, "Retry"))
    await waitUntil(() => region("status") !== null, "no outcome")
    expect(region("status")).toBe("Added 3 documents to Rental taxes.")
  })

  test("no collections shows the empty state with Cancel only", async () => {
    stubCollectionsCore({ list: "empty" })
    await mount()
    await click(find(container, "Add to a collection"))
    await waitUntil(() => region("status") !== null, "no empty state")
    expect(region("status")).toBe(
      "No collections yet Start an Ask thread to create one."
    )
    expect(
      Array.from(container.querySelectorAll("button")).map((b) => b.textContent)
    ).toEqual(["Cancel"])
  })

  test("a list that cannot load shows the error and Retry loads it again", async () => {
    const core = stubCollectionsCore({ list: "fail" })
    await mount()
    await click(find(container, "Add to a collection"))
    await waitUntil(() => region("alert") !== null, "no error")
    core.mode.list = "ok"
    await click(button(container, "Retry"))
    await waitUntil(() => options().length === 2, "collections did not load")
  })

  test("Cancel returns to the choice", async () => {
    stubCollectionsCore()
    await mount()
    await startPicker()
    await click(button(container, "Cancel"))
    expect(text()).toContain("3 documents ready")
  })
})
