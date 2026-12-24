// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { Open } from "../components/things/context"
import CollectionsThing from "../components/things/collections"
import { CollectionsView } from "../components/collections-view"
import { stubCollectionsCore } from "./collections-harness"
import {
  membersShown,
  press,
  submitForm,
  textOf,
  tick,
  typeName,
} from "./collections-page-harness"
import {
  QUOTE_SHA,
  ROOF_ID,
  TAXES_ID,
  taxesMembers,
  THREAD_ID,
} from "./fixtures/collections"
import { Shell } from "./thing-harness"
import { button } from "./upload-harness"
import { waitUntil, WAITING_TEST_TIMEOUT_MS } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const push = vi.fn()
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

let container: HTMLElement
let root: Root
const openThing = vi.fn<Open>()

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  openThing.mockClear()
  push.mockClear()
})

async function show(tree: ReactNode) {
  await act(async () => {
    root.render(<Shell open={openThing}>{tree}</Shell>)
    await tick()
  })
}

const text = () => container.textContent ?? ""
const heading = () => textOf(container, "h2")
const listRows = () =>
  Array.from(
    container.querySelectorAll<HTMLAnchorElement>(
      '[aria-label="Collections"] a'
    )
  )
const memberNames = () =>
  Array.from(
    container.querySelectorAll('[aria-label^="Documents in "] > li')
  ).map((row) => row.querySelector("a")?.textContent)

async function open(core = stubCollectionsCore(), id: string = TAXES_ID) {
  await show(<CollectionsView selectedId={id} />)
  await membersShown(container)
  return core
}

const sent = (core: ReturnType<typeof stubCollectionsCore>, method: string) =>
  core.calls.filter((call) => call.method === method)

describe("opening a collection", () => {
  test(
    "each row opens its collection, at the size the list has",
    async () => {
      stubCollectionsCore()
      await show(<CollectionsThing params={{}} size="card" />)
      await waitUntil(() => listRows().length === 2, "list did not load")
      expect(listRows().map((row) => row.getAttribute("href"))).toEqual([
        `/?open=collections&collection=${TAXES_ID}`,
        `/?open=collections&collection=${ROOF_ID}`,
      ])
      await show(<CollectionsThing params={{}} size="full" />)
      expect(listRows()[0]?.getAttribute("href")).toBe(
        `/?open=collections&collection=${TAXES_ID}&full=1`
      )
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "All collections goes back to the list",
    async () => {
      await open()
      await press(container, "All collections")
      expect(openThing).toHaveBeenCalledWith("collections", undefined, {
        full: true,
      })
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "Ask about this starts a chat on the collection",
    async () => {
      const core = await open()
      await press(container, "Ask about this")
      await waitUntil(() => push.mock.calls.length > 0, "no chat")
      expect(sent(core, "POST")).toEqual([
        {
          method: "POST",
          url: "/api/core/conversations",
          body: { collectionId: TAXES_ID, title: "Rental taxes" },
        },
      ])
      expect(push).toHaveBeenCalledExactlyOnceWith(`/?thread=${THREAD_ID}`)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "reads the collection's documents from core and shows each with its entity and type",
    async () => {
      const core = await open()
      expect(heading()).toBe("Rental taxes")
      expect(
        core.calls.filter((call) => call.url.startsWith("/api/core/documents"))
      ).toEqual([
        {
          method: "GET",
          url: `/api/core/documents?collection=${TAXES_ID}&limit=200&offset=0`,
          body: null,
        },
      ])
      expect(text()).toContain("roof-quote.pdf")
      expect(text()).toContain("Rental · Quote")
      expect(text()).toContain("14 documents · Oct 12")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "follows every page of a collection larger than one page",
    async () => {
      const core = await open(stubCollectionsCore({ documents: "paged" }))
      const offsets = core.calls
        .filter((call) => call.url.startsWith("/api/core/documents"))
        .map((call) => new URL(call.url, "http://example.invalid").search)
      expect(offsets).toEqual([
        `?collection=${TAXES_ID}&limit=200&offset=0`,
        `?collection=${TAXES_ID}&limit=200&offset=2`,
      ])
      expect(text()).toContain("lease-unit2.pdf")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "names a document without a title by its source and short hash",
    async () => {
      await open(stubCollectionsCore({ documents: "untitled" }))
      expect(memberNames()).toEqual(["Gmail (dddddddd)"])
      expect(
        container.querySelector(
          '[aria-label="Remove Gmail (dddddddd) from Rental taxes"]'
        )
      ).not.toBeNull()
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "opens another collection when the URL changes",
    async () => {
      const core = await open()
      await show(<CollectionsView selectedId={ROOF_ID} />)
      await waitUntil(() => heading() === "Roof repair", "did not switch")
      expect(
        core.calls.some((call) =>
          call.url.includes(`/api/core/documents?collection=${ROOF_ID}`)
        )
      ).toBe(true)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "opens nothing for a collection that is not in the list",
    async () => {
      const core = stubCollectionsCore()
      await show(
        <CollectionsView selectedId="99999999-9999-4999-8999-999999999999" />
      )
      await waitUntil(
        () => text().includes("This collection is not here."),
        "list did not load"
      )
      expect(heading()).toBeNull()
      expect(
        core.calls.some((call) => call.url.startsWith("/api/core/documents"))
      ).toBe(false)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "Retry reloads the list after a failed read",
    async () => {
      const core = stubCollectionsCore({ list: "fail" })
      await show(<CollectionsView />)
      await waitUntil(
        () => textOf(container, '[role="alert"]') !== null,
        "no alert"
      )
      core.mode.list = "ok"
      await press(container, "Retry")
      await waitUntil(() => listRows().length === 2, "list did not reload")
      expect(sent(core, "GET")).toHaveLength(2)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "Retry reloads a collection's documents after a failed read",
    async () => {
      const core = stubCollectionsCore({ documents: "fail" })
      await show(<CollectionsView selectedId={TAXES_ID} />)
      await waitUntil(
        () => textOf(container, '[role="alert"]') !== null,
        "no alert"
      )
      core.mode.documents = "ok"
      await press(container, "Retry")
      await membersShown(container)
      expect(text()).toContain("roof-quote.pdf")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "answers a malformed documents list as a failed read",
    async () => {
      stubCollectionsCore({ documents: "malformed" })
      await show(<CollectionsView selectedId={TAXES_ID} />)
      await waitUntil(
        () =>
          textOf(container, '[role="alert"]') ===
          "Couldn't load this collection.",
        "no alert"
      )
    },
    WAITING_TEST_TIMEOUT_MS
  )
})

describe("renaming a collection", () => {
  test(
    "sends the trimmed name and shows it",
    async () => {
      const core = await open()
      await press(container, "Rename")
      const input = container.querySelector<HTMLInputElement>("form input")
      expect(input?.value).toBe("Rental taxes")
      await typeName(container, "  Studio receipts ")
      await submitForm(container)
      await waitUntil(() => heading() === "Studio receipts", "not renamed")
      expect(sent(core, "PATCH")).toEqual([
        {
          method: "PATCH",
          url: `/api/core/collections/${TAXES_ID}`,
          body: { name: "Studio receipts" },
        },
      ])
      expect(container.querySelector("form")).toBeNull()
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "Save is off for a blank name and nothing is sent",
    async () => {
      const core = await open()
      await press(container, "Rename")
      await typeName(container, "   ")
      expect(button(container, "Save").disabled).toBe(true)
      await submitForm(container)
      expect(sent(core, "PATCH")).toEqual([])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "keeping the same name closes the form without a call",
    async () => {
      const core = await open()
      await press(container, "Rename")
      await typeName(container, "Rental taxes ")
      await submitForm(container)
      expect(container.querySelector("form")).toBeNull()
      expect(sent(core, "PATCH")).toEqual([])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "Cancel closes the form and keeps the name",
    async () => {
      const core = await open()
      await press(container, "Rename")
      await typeName(container, "Something else")
      await press(container, "Cancel")
      expect(container.querySelector("form")).toBeNull()
      expect(heading()).toBe("Rental taxes")
      expect(sent(core, "PATCH")).toEqual([])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "a name that is taken keeps the form open with the name, until the next edit",
    async () => {
      await open(stubCollectionsCore({ rename: "taken" }))
      await press(container, "Rename")
      await typeName(container, "Roof repair")
      await submitForm(container)
      await waitUntil(
        () => textOf(container, '[role="alert"]') !== null,
        "no alert"
      )
      expect(textOf(container, '[role="alert"]')).toBe(
        "A collection named Roof repair already exists."
      )
      expect(
        container.querySelector("form input")?.getAttribute("aria-invalid")
      ).toBe("true")
      expect(heading()).toBe("Rental taxes")
      await typeName(container, "Roof repairs")
      expect(textOf(container, '[role="alert"]')).toBeNull()
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "a failed rename says nothing changed and Retry sends it again",
    async () => {
      const core = await open(stubCollectionsCore({ rename: "fail" }))
      await press(container, "Rename")
      await typeName(container, "Studio receipts")
      await submitForm(container)
      await waitUntil(
        () => textOf(container, '[role="alert"]') !== null,
        "no alert"
      )
      expect(heading()).toBe("Rental taxes")
      core.mode.rename = "ok"
      await press(container, "Retry")
      await waitUntil(() => heading() === "Studio receipts", "not renamed")
      expect(sent(core, "PATCH").map((call) => call.body)).toEqual([
        { name: "Studio receipts" },
        { name: "Studio receipts" },
      ])
      expect(textOf(container, '[role="alert"]')).toBeNull()
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "a rename core answers with something else counts as failed",
    async () => {
      await open(stubCollectionsCore({ rename: "malformed" }))
      await press(container, "Rename")
      await typeName(container, "Studio receipts")
      await submitForm(container)
      await waitUntil(
        () =>
          textOf(container, '[role="alert"]') ===
          "Couldn't update the collection. Nothing changed.",
        "no alert"
      )
    },
    WAITING_TEST_TIMEOUT_MS
  )
})

describe("archiving a collection", () => {
  test(
    "asks first, and Cancel sends nothing",
    async () => {
      const core = await open()
      await press(container, "Archive")
      expect(text()).toContain("Archive Rental taxes?")
      await press(container, "Cancel")
      expect(text()).not.toContain("Archive Rental taxes?")
      expect(sent(core, "PATCH")).toEqual([])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "Archive sends archived: true and says so",
    async () => {
      const core = await open()
      await press(container, "Archive")
      await press(container, "Archive")
      await waitUntil(
        () =>
          textOf(container, '[role="status"]') ===
          "Rental taxes archived. Its chats stay readable.",
        "not archived"
      )
      expect(sent(core, "PATCH")).toEqual([
        {
          method: "PATCH",
          url: `/api/core/collections/${TAXES_ID}`,
          body: { archived: true },
        },
      ])
      expect(heading()).toBeNull()
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "a failed archive closes the question, says nothing changed and Retry sends it again",
    async () => {
      const core = await open(stubCollectionsCore({ archive: "fail" }))
      await press(container, "Archive")
      await press(container, "Archive")
      await waitUntil(
        () => textOf(container, '[role="alert"]') !== null,
        "no alert"
      )
      expect(textOf(container, '[role="alert"]')).toBe(
        "Couldn't update the collection. Nothing changed."
      )
      expect(heading()).toBe("Rental taxes")
      core.mode.archive = "ok"
      await press(container, "Retry")
      await waitUntil(() => heading() === null, "not archived")
      expect(sent(core, "PATCH")).toHaveLength(2)
    },
    WAITING_TEST_TIMEOUT_MS
  )
})

describe("removing a document", () => {
  test(
    "sends the document's hash, drops its row and the count, and says it stays in Documents",
    async () => {
      const core = await open()
      await press(container, "Remove roof-quote.pdf from Rental taxes")
      await waitUntil(
        () => textOf(container, '[role="status"]') !== null,
        "no confirmation"
      )
      expect(sent(core, "DELETE")).toEqual([
        {
          method: "DELETE",
          url: `/api/core/collections/${TAXES_ID}/members`,
          body: { sha256s: [QUOTE_SHA] },
        },
      ])
      expect(textOf(container, '[role="status"]')).toBe(
        "Removed roof-quote.pdf. It is still in Documents."
      )
      expect(text()).not.toContain("Rental · Quote")
      expect(memberNames()).toHaveLength(taxesMembers.length - 1)
      expect(text()).toContain("13 documents · Oct 12")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "a failed removal keeps the row and Retry sends it again",
    async () => {
      const core = await open(stubCollectionsCore({ remove: "fail" }))
      await press(container, "Remove roof-quote.pdf from Rental taxes")
      await waitUntil(
        () => textOf(container, '[role="alert"]') !== null,
        "no alert"
      )
      expect(textOf(container, '[role="alert"]')).toBe(
        "Couldn't update the collection. Nothing changed."
      )
      expect(memberNames()).toHaveLength(taxesMembers.length)
      core.mode.remove = "ok"
      await press(container, "Retry")
      await waitUntil(
        () => textOf(container, '[role="status"]') !== null,
        "no confirmation"
      )
      expect(memberNames()).toHaveLength(taxesMembers.length - 1)
      expect(sent(core, "DELETE")).toHaveLength(2)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "removing the last document leaves the empty state",
    async () => {
      await open(stubCollectionsCore({ documents: "single" }))
      await press(container, "Remove roof-quote.pdf from Rental taxes")
      await waitUntil(
        () => text().includes("No documents in this collection"),
        "not empty"
      )
      expect(
        container.querySelector('[aria-label^="Documents in "]')
      ).toBeNull()
    },
    WAITING_TEST_TIMEOUT_MS
  )
})
