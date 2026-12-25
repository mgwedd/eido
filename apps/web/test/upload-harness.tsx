import { act } from "react"
import { vi } from "vitest"
import { FakeXhr } from "./fake-xhr"
import { uploadEntities } from "./fixtures/uploads"

/** Stubs fetch for the upload card: core's entity reads and the reachability probe. */
function stubCore(options: {
  defaultEntityId: string | null
  reachable?: boolean
  /** Answers any other request (collections, threads); return undefined to fall through to the 204 default. */
  extra?: (url: string, init: RequestInit | undefined) => Response | undefined
}) {
  const reachable = options.reachable ?? true
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      if (url.endsWith("/healthz")) {
        return reachable
          ? Promise.resolve(new Response(null, { status: 204 }))
          : Promise.reject(new TypeError("network"))
      }
      if (url.endsWith("/api/core/entities"))
        return Promise.resolve(Response.json({ entities: uploadEntities }))
      if (url.endsWith("/api/core/default-entity"))
        return Promise.resolve(
          Response.json({ entityId: options.defaultEntityId })
        )
      const extra = options.extra?.(url, init)
      if (extra !== undefined) return Promise.resolve(extra)
      return Promise.resolve(new Response(null, { status: 204 }))
    })
  )
  FakeXhr.install()
}

function sectionOf(container: HTMLElement): HTMLElement {
  const section = container.querySelector<HTMLElement>(
    '[aria-label="Upload documents"]'
  )
  if (section === null) throw new Error("no upload section")
  return section
}

/** Fires one drag event carrying `types` (and `files` for a drop) at the upload section. */
async function drag(
  container: HTMLElement,
  type: "dragenter" | "dragover" | "dragleave" | "drop",
  init: { types?: string[]; files?: File[] } = {}
): Promise<Event> {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, "dataTransfer", {
    value: { types: init.types ?? ["Files"], files: init.files ?? [] },
  })
  await act(async () => {
    sectionOf(container).dispatchEvent(event)
    await Promise.resolve()
  })
  return event
}

function drop(container: HTMLElement, files: File[]) {
  return drag(container, "drop", { files })
}

/** What the file input holds after the owner picks files in the dialog. */
async function choose(container: HTMLElement, files: File[]) {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')
  if (input === null) throw new Error("no file input")
  Object.defineProperty(input, "files", { value: files, configurable: true })
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }))
    await Promise.resolve()
  })
}

async function pickEntity(container: HTMLElement, id: string) {
  const select = container.querySelector<HTMLSelectElement>(
    'select[aria-label="Business"]'
  )
  if (select === null) throw new Error("no entity select")
  await act(async () => {
    select.value = id
    select.dispatchEvent(new Event("change", { bubbles: true }))
    await Promise.resolve()
  })
}

function button(container: HTMLElement, name: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button")).find(
    (candidate) =>
      candidate.textContent?.trim() === name ||
      candidate.getAttribute("aria-label") === name
  )
  if (found === undefined) throw new Error(`no button named ${name}`)
  return found
}

/** Runs `step` (a response on the fake request, say) and lets React render what followed. */
async function settleAfter(step: () => void) {
  await act(async () => {
    step()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

export {
  button,
  choose,
  drag,
  drop,
  pickEntity,
  sectionOf,
  settleAfter,
  stubCore,
}
