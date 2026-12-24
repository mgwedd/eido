// @vitest-environment happy-dom
import { act } from "react"
import { stubCollectionsCore } from "./collections-harness"
import { DocumentsCollect } from "../components/documents-collect"
import { LEASE_SHA, QUOTE_SHA, RECEIPT_SHA } from "./fixtures/collections"
import { describeStates, type StateCase } from "./render-states"
import { button } from "./upload-harness"
import { waitUntil } from "./wait-until"

const THREE = [LEASE_SHA, RECEIPT_SHA, QUOTE_SHA]

/** A button by its label, or a choice card by its bold title (the card also carries a detail line). */
function find(container: HTMLElement, name: string): HTMLButtonElement {
  const card = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.querySelector("b")?.textContent === name
  )
  return card ?? button(container, name)
}

const collect = () => (
  <DocumentsCollect sha256s={THREE} onOpenThread={() => {}} />
)

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function press(container: HTMLElement, name: string) {
  await act(async () => {
    find(container, name).click()
    await tick()
  })
}

async function typeName(container: HTMLElement, value: string) {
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
    await tick()
  })
}

async function startThread(container: HTMLElement) {
  await press(container, "Ask about them")
  await typeName(container, "Rental taxes")
  await press(container, "Start the chat")
}

async function pickFirstAndAdd(container: HTMLElement) {
  await press(container, "Add to a collection")
  await waitUntil(
    () => container.querySelector('[role="option"]') !== null,
    "collections did not load"
  )
  await act(async () => {
    container.querySelector<HTMLElement>('[role="option"]')?.click()
    await tick()
  })
  await press(container, "Add 3 documents")
}

const regionText = (container: HTMLElement, role: string) =>
  container.querySelector(`[role="${role}"]`)?.textContent?.trim()

function row(
  state: string,
  core: Parameters<typeof stubCollectionsCore>[0],
  drive: (container: HTMLElement) => Promise<void>,
  role: "status" | "alert",
  message: string
): StateCase {
  return {
    state,
    render: () => {
      stubCollectionsCore(core)
      return collect()
    },
    settle: async (container) => {
      await drive(container)
      await waitUntil(
        () => regionText(container, role) === message,
        `the ${state} state did not appear`
      )
    },
    role,
    message,
  }
}

describeStates("documents collect states", [
  row(
    "stored",
    {},
    (container) => press(container, "Store for later"),
    "status",
    "Stored 3 documents."
  ),
  row(
    "starting a thread",
    { create: "pending" },
    startThread,
    "status",
    "Starting the chat…"
  ),
  row(
    "name taken",
    { create: "taken" },
    startThread,
    "alert",
    "A collection named Rental taxes already exists."
  ),
  row(
    "no collections",
    { list: "empty" },
    (container) => press(container, "Add to a collection"),
    "status",
    "No collections yet Ask about these documents to create one."
  ),
  row(
    "adding",
    { members: "pending" },
    pickFirstAndAdd,
    "status",
    "Adding 3 documents…"
  ),
  row(
    "added",
    {},
    pickFirstAndAdd,
    "status",
    "Added 3 documents to Rental taxes."
  ),
  row(
    "error",
    { members: "fail" },
    pickFirstAndAdd,
    "alert",
    "Couldn't add documents. Nothing changed."
  ),
])
