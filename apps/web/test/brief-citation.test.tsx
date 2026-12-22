// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { BriefCitation } from "@/components/brief-citation"
import { waitUntil } from "./wait-until"

vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}))

const documentId = "a".repeat(64)
let container: HTMLElement
let root: Root

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ""
  vi.unstubAllGlobals()
})

function render() {
  act(() =>
    root.render(
      <BriefCitation
        number={2}
        text="Water bill due Friday."
        documentId={documentId}
        href={`/documents/${documentId}?start=1&end=9`}
      />
    )
  )
  return container.querySelector("a")!
}

const card = () => document.querySelector('[data-slot="hover-card-content"]')

async function open(link: HTMLElement) {
  act(() => link.focus())
  await waitUntil(() => card() !== null, "the hover card did not open")
}

test("the citation is a link to the passage, named by its line, and asks for nothing until it opens", () => {
  const fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
  const link = render()
  expect(link.getAttribute("href")).toBe(
    `/documents/${documentId}?start=1&end=9`
  )
  expect(link.getAttribute("aria-label")).toBe(
    "Source citation for: Water bill due Friday."
  )
  expect(link.textContent).toBe("2")
  expect(fetchMock).not.toHaveBeenCalled()
})

test("focus opens the card with what the press does, and says so when the name cannot be read", async () => {
  const fetchMock = vi.fn(() =>
    Promise.resolve(new Response("nope", { status: 503 }))
  )
  vi.stubGlobal("fetch", fetchMock)
  await open(render())
  await waitUntil(() => fetchMock.mock.calls.length > 0, "no lookup was made")
  expect(card()?.textContent).toBe("Opens the passage this line comes from")
})

test("the open card names the document", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json({
          documents: [
            {
              sha256: documentId,
              name: "Water invoice",
              source: "gmail",
              sourceRef: "ref-1",
              mime: "message/rfc822",
              type: null,
              typeSource: null,
              entity: {
                id: "entity-1",
                kind: "property",
                name: "Home",
                tag: "home",
              },
              ingestedAt: "2030-01-01T00:00:00.000Z",
              occurredAt: null,
              keyFacts: [],
            },
          ],
          nextOffset: null,
        })
      )
    )
  )
  await open(render())
  await waitUntil(
    () => card()?.textContent.includes("Water invoice") === true,
    "the document's name did not show"
  )
})
