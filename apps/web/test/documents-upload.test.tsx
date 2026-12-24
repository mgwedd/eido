// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { DocumentsUpload } from "../components/documents-upload"
import { ReachabilityProvider } from "../components/reachability"
import { FakeXhr } from "./fake-xhr"
import {
  TAXES_ID,
  THREAD_ID,
  createdCollection,
  existingCollections,
  startedThread,
} from "./fixtures/collections"
import {
  PERSONAL_ID,
  PROPERTY_ID,
  SHA,
  coreError,
  failedResult,
  indexedResult,
} from "./fixtures/uploads"
import {
  button,
  choose,
  drag,
  drop,
  pickEntity,
  sectionOf,
  settleAfter,
  stubCore,
} from "./upload-harness"
import { waitUntil, WAITING_TEST_TIMEOUT_MS } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
const onUploaded = vi.fn()
const onOpenThread = vi.fn()

const lease = () => new File(["%PDF"], "lease.pdf")
const photo = () => new File(["png"], "scan.png")

async function mount() {
  await act(async () => {
    root.render(
      <ReachabilityProvider>
        <DocumentsUpload onUploaded={onUploaded} onOpenThread={onOpenThread} />
      </ReachabilityProvider>
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  // The entity list has loaded once its options are in the select.
  await waitUntil(
    () => container.querySelectorAll("select option").length > 1,
    "entities did not load"
  )
}

const rowStatus = () =>
  Array.from(
    container.querySelectorAll(
      '[aria-label="Uploaded files"] [role="status"], [aria-label="Uploaded files"] [role="alert"]'
    )
  ).map((node) => node.textContent)

const collectPanel = () =>
  container.querySelector('[aria-label="What to do with these documents"]')

const chips = () =>
  Array.from(
    container.querySelectorAll(
      '[aria-label="Uploaded files"] [data-slot="upload-state"]'
    )
  ).map((node) => node.textContent)

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  onUploaded.mockClear()
  onOpenThread.mockClear()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe("DocumentsUpload", () => {
  test(
    "a dropped file goes up with core's default entity and walks uploading, parsing, parsed",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      await drop(container, [lease()])
      const xhr = FakeXhr.last()
      expect(xhr.url).toBe("/api/core/uploads?name=lease.pdf")
      expect(rowStatus()).toEqual(["Uploading · 0%"])

      await settleAfter(() => xhr.progress(2, 4))
      expect(rowStatus()).toEqual(["Uploading · 50%"])
      expect(
        container
          .querySelector('[role="progressbar"]')
          ?.getAttribute("aria-valuenow")
      ).toBe("50")

      await settleAfter(() => xhr.sentAll())
      expect(rowStatus()).toEqual(["Parsing"])

      await settleAfter(() => xhr.respond(201, indexedResult))
      expect(rowStatus()).toEqual(["Rental"])
      expect(chips()).toEqual(["Parsed"])
      expect(onUploaded).toHaveBeenCalledTimes(1)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "the chosen entity is sent with the file",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      await pickEntity(container, PROPERTY_ID)
      await drop(container, [lease()])
      expect(FakeXhr.last().url).toBe(
        `/api/core/uploads?name=lease.pdf&entity=${PROPERTY_ID}`
      )
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "the Entity select names the default entity",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      const options = Array.from(
        container.querySelectorAll("select option")
      ).map((option) => option.textContent)
      expect(options).toEqual(["Default (Personal)", "Personal", "Rental"])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "Choose files opens the picker and uploads what was picked, several at once",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      const input =
        container.querySelector<HTMLInputElement>('input[type="file"]')
      const click = vi.spyOn(input as HTMLInputElement, "click")
      await act(async () => {
        button(container, "Choose files").click()
        await Promise.resolve()
      })
      expect(click).toHaveBeenCalledTimes(1)

      await choose(container, [lease(), photo()])
      expect(FakeXhr.instances.map((xhr) => xhr.url)).toEqual([
        "/api/core/uploads?name=lease.pdf",
        "/api/core/uploads?name=scan.png",
      ])
      expect(rowStatus()).toEqual(["Uploading · 0%", "Uploading · 0%"])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "dragging files over the card shows the drop prompt, leaving clears it, and a non-file drag is ignored",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      const prompt = () => sectionOf(container).querySelector("p")?.textContent
      expect(prompt()).toBe("Drop files here")

      await drag(container, "dragenter", { types: ["text/plain"] })
      expect(prompt()).toBe("Drop files here")

      await drag(container, "dragenter")
      await drag(container, "dragenter")
      expect(prompt()).toBe("Drop to upload")
      await drag(container, "dragleave")
      expect(prompt()).toBe("Drop to upload")
      await drag(container, "dragleave")
      expect(prompt()).toBe("Drop files here")

      const over = await drag(container, "dragover")
      expect(over.defaultPrevented).toBe(true)
      const ignored = await drag(container, "dragover", {
        types: ["text/plain"],
      })
      expect(ignored.defaultPrevented).toBe(false)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "dropping ends the drag highlight; dropping nothing uploads nothing",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      await drag(container, "dragenter")
      await drop(container, [])
      expect(sectionOf(container).querySelector("p")?.textContent).toBe(
        "Drop files here"
      )
      expect(FakeXhr.instances).toHaveLength(0)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "Cancel aborts an upload and removes its row",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      await drop(container, [lease(), photo()])
      await settleAfter(() =>
        button(container, "Cancel upload of lease.pdf").click()
      )
      expect(FakeXhr.instances[0]?.aborted).toBe(true)
      expect(FakeXhr.instances[1]?.aborted).toBe(false)
      expect(container.textContent).not.toContain("lease.pdf")
      expect(container.textContent).toContain("scan.png")
      expect(onUploaded).not.toHaveBeenCalled()
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "closing the page aborts uploads still in flight",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      await drop(container, [lease()])
      act(() => root.unmount())
      expect(FakeXhr.last().aborted).toBe(true)
      root = createRoot(container)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "each failure shows its own message and chip, and only a new document reloads the list",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      const names = ["a.pdf", "b.png", "c.exe", "d.pdf", "e.pdf", "f.pdf"]
      await drop(
        container,
        names.map((name) => new File(["x"], name))
      )
      const [a, b, c, d, e, f] = FakeXhr.instances
      await settleAfter(() => {
        a?.respond(200, indexedResult)
        b?.respond(200, failedResult("ocr_unavailable"))
        c?.respond(415, coreError("unsupported_format", "no"))
        d?.respond(413, coreError("payload_too_large", "big"))
        e?.respond(500, "oops")
        f?.fail()
      })
      expect(rowStatus()).toEqual([
        "Already uploaded. It can still go in a collection.",
        "Couldn't read this scan. Text recognition isn't available.",
        "This file type isn't supported.",
        "Larger than 25 MB.",
        "Couldn't upload this file.",
        "Couldn't upload this file.",
      ])
      expect(chips()).toEqual([
        "Duplicate",
        "Failed",
        "Unsupported",
        "Too large",
        "Failed",
        "Failed",
      ])
      expect(onUploaded).not.toHaveBeenCalled()
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "a file over 25 MB is marked too large without a request",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      const big = new File(["x"], "big.pdf")
      Object.defineProperty(big, "size", { value: 26 * 1024 * 1024 })
      await drop(container, [big])
      expect(FakeXhr.instances).toHaveLength(0)
      expect(rowStatus()).toEqual(["Larger than 25 MB."])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "a new batch clears finished rows but keeps files still uploading",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      await drop(container, [lease(), photo()])
      await settleAfter(() => FakeXhr.instances[0]?.respond(201, indexedResult))
      expect(rowStatus()).toEqual(["Rental", "Uploading · 0%"])
      await drop(container, [new File(["x"], "next.pdf")])
      expect(container.textContent).not.toContain("lease.pdf")
      expect(container.textContent).toContain("scan.png")
      expect(container.textContent).toContain("next.pdf")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "the collect panel waits for the whole batch and counts each stored document once",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      await drop(container, [lease(), photo(), new File(["x"], "again.pdf")])
      const [first, second, third] = FakeXhr.instances
      await settleAfter(() => first?.respond(201, indexedResult))
      expect(collectPanel()).toBeNull()

      await settleAfter(() => {
        second?.respond(201, { ...indexedResult, sha256: "b".repeat(64) })
        // The same bytes again: core answers 200 with the hash it already holds.
        third?.respond(200, indexedResult)
      })
      expect(collectPanel()?.textContent).toContain("2 documents ready")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "a batch where nothing was stored offers no collect panel",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      await drop(container, [photo()])
      await settleAfter(() =>
        FakeXhr.last().respond(200, failedResult("unreadable"))
      )
      expect(rowStatus()).toHaveLength(1)
      expect(collectPanel()).toBeNull()
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "starting a thread from the panel puts the stored documents in a new collection and hands the thread to the page",
    async () => {
      const members: unknown[] = []
      stubCore({
        defaultEntityId: PERSONAL_ID,
        extra: (url, init) => {
          if (url === "/api/core/collections" && init?.method === "POST")
            return Response.json(createdCollection("Rental taxes"), {
              status: 201,
            })
          if (url.endsWith("/members")) {
            members.push(
              JSON.parse(typeof init?.body === "string" ? init.body : "null")
            )
            return Response.json(existingCollections[0])
          }
          if (url === "/api/core/conversations")
            return Response.json(startedThread(TAXES_ID, "Rental taxes"), {
              status: 201,
            })
          return undefined
        },
      })
      await mount()
      await drop(container, [lease()])
      await settleAfter(() => FakeXhr.last().respond(201, indexedResult))
      const card = (title: string) =>
        Array.from(container.querySelectorAll("button")).find(
          (candidate) => candidate.querySelector("b")?.textContent === title
        )
      await settleAfter(() => card("Ask about them")?.click())
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Collection name"]'
      )
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value"
        )?.set?.call(input, "Rental taxes")
        input?.dispatchEvent(new Event("input", { bubbles: true }))
        await Promise.resolve()
      })
      await settleAfter(() => button(container, "Start the chat").click())
      await waitUntil(
        () => onOpenThread.mock.calls.length > 0,
        "the thread did not open"
      )
      expect(members).toEqual([{ sha256s: [SHA] }])
      expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(THREAD_ID)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  describe("with no default entity", () => {
    test(
      "files wait for an entity: nothing is sent, the banner asks, Upload stays off",
      async () => {
        stubCore({ defaultEntityId: null })
        await mount()
        await drop(container, [lease()])
        expect(FakeXhr.instances).toHaveLength(0)
        expect(rowStatus()).toEqual(["No business chosen"])
        expect(chips()).toEqual(["Needs a business"])
        expect(container.querySelector('[role="alert"]')?.textContent).toBe(
          "Choose a business Whose are these? Pick one, then upload them again."
        )
        expect(button(container, "Upload").disabled).toBe(true)
      },
      WAITING_TEST_TIMEOUT_MS
    )

    test(
      "choosing an entity enables Upload, which sends the waiting files with it",
      async () => {
        stubCore({ defaultEntityId: null })
        await mount()
        await drop(container, [lease(), photo()])
        await pickEntity(container, PROPERTY_ID)
        expect(button(container, "Upload").disabled).toBe(false)
        await act(async () => {
          button(container, "Upload").click()
          await Promise.resolve()
        })
        expect(FakeXhr.instances.map((xhr) => xhr.url)).toEqual([
          `/api/core/uploads?name=lease.pdf&entity=${PROPERTY_ID}`,
          `/api/core/uploads?name=scan.png&entity=${PROPERTY_ID}`,
        ])
        expect(container.querySelector('[role="alert"]')).toBeNull()
      },
      WAITING_TEST_TIMEOUT_MS
    )

    test(
      "the select offers a Choose a business prompt first",
      async () => {
        stubCore({ defaultEntityId: null })
        await mount()
        expect(container.querySelector("select option")?.textContent).toBe(
          "Choose a business"
        )
      },
      WAITING_TEST_TIMEOUT_MS
    )
  })

  test(
    "when core answers entity_required the file goes back to waiting for an entity",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID })
      await mount()
      await drop(container, [lease()])
      await settleAfter(() =>
        FakeXhr.last().respond(422, coreError("entity_required", "pick"))
      )
      expect(rowStatus()).toEqual(["No business chosen"])
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "Choose a business"
      )
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "while Eido is unreachable the card is disabled, says so, and ignores drops",
    async () => {
      stubCore({ defaultEntityId: PERSONAL_ID, reachable: false })
      await act(async () => {
        root.render(
          <ReachabilityProvider>
            <DocumentsUpload
              onUploaded={onUploaded}
              onOpenThread={onOpenThread}
            />
          </ReachabilityProvider>
        )
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await waitUntil(
        () => container.querySelector('[role="alert"]') !== null,
        "the offline message did not appear"
      )
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        "Upload needs a connection to the Mac."
      )
      expect(sectionOf(container).getAttribute("aria-disabled")).toBe("true")
      expect(button(container, "Choose files").disabled).toBe(true)
      expect(
        container.querySelector<HTMLSelectElement>("select")?.disabled
      ).toBe(true)
      const dropped = await drop(container, [lease()])
      expect(dropped.defaultPrevented).toBe(false)
      expect(FakeXhr.instances).toHaveLength(0)
    },
    WAITING_TEST_TIMEOUT_MS
  )
})
