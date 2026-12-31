// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AccessEditor } from "../components/access/access-editor"
import { NameForm } from "../components/inbox/change-sentence"
import { KeyForm } from "../components/inference-key-form"
import { ProtonDriveView } from "../components/proton-drive-view"
import { QueueEditForm } from "../components/queue-edit-sheet"
import { UnsavedWorkProvider } from "../components/things/context"
import RoutinesThing from "../components/things/routines"
import MemoriesCard from "../components/things/memories"
import { accessView } from "./fixtures/access"
import { rentNote, routinesView } from "./fixtures/routines"
import { memoriesCore } from "./memories-core"
import { json, stubOwnerGate } from "./owner-gate"
import { answerFetch } from "./thing-harness"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

// The forms of the cards tell their card that they hold something not saved, and when they no
// longer do. What the card does with it is in chat.test.tsx.

let container: HTMLElement
let root: Root
const unsaved = new Set<object>()

beforeEach(() => {
  unsaved.clear()
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const show = (form: ReactNode) =>
  act(async () => {
    root.render(
      <UnsavedWorkProvider
        value={(work, on) => {
          if (on) unsaved.add(work)
          else unsaved.delete(work)
        }}
      >
        {form}
      </UnsavedWorkProvider>
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
const type = (selector: string, value: string) =>
  act(() => {
    const input = container.querySelector<
      HTMLInputElement | HTMLTextAreaElement
    >(selector)
    if (input === null) throw new Error(`no ${selector}`)
    const proto =
      input instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : HTMLTextAreaElement.prototype
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })

test("an edited proposal, until it is as it was", async () => {
  await show(
    <QueueEditForm
      intentId="i-1"
      kind="things.add_todo"
      payload={JSON.stringify({
        kind: "things.add_todo",
        args: { title: "Pay rent" },
      })}
      strength="tap"
      busy={false}
      refusal={null}
      onSubmit={() => undefined}
      onCancel={() => undefined}
    />
  )
  const title = [...container.querySelectorAll("input")].find(
    ({ value }) => value === "Pay rent"
  )?.id
  expect(unsaved.size).toBe(0)
  type(`[id="${title ?? ""}"]`, "Pay the rent")
  expect(unsaved.size).toBe(1)
  type(`[id="${title ?? ""}"]`, "Pay rent")
  expect(unsaved.size).toBe(0)
})

test("a name being typed for a group of mail, until it is as it was", async () => {
  await show(
    <NameForm
      label="Group name"
      initial="Receipts"
      problem={() => undefined}
      onSave={() => undefined}
      onCancel={() => undefined}
    />
  )
  expect(unsaved.size).toBe(0)
  type("input", "Bills")
  expect(unsaved.size).toBe(1)
  type("input", "Receipts")
  expect(unsaved.size).toBe(0)
})

test("changed access rules, until the editor is gone", async () => {
  await show(
    <AccessEditor
      view={accessView()}
      onSave={() => Promise.resolve({ status: "cancelled" })}
      onDecline={() => Promise.resolve(undefined)}
      onTry={() => Promise.reject(new Error("nothing is tested here"))}
      onSwitchedOn={() => Promise.resolve({ status: "ready", tools: [] })}
    />
  )
  expect(unsaved.size).toBe(0)
  type('input[type="range"]', "0")
  expect(unsaved.size).toBe(1)
  await show(null)
  expect(unsaved.size).toBe(0)
})

test("a settings form that something was typed in, a secret too", async () => {
  stubOwnerGate({
    "/proton-drive": json(200, {
      verified: true,
      settings: { folders: [] },
      locked: [],
    }),
  })
  await show(<ProtonDriveView />)
  expect(unsaved.size).toBe(0)
  type('input[type="password"]', "own words")
  expect(unsaved.size).toBe(1)
})

test("a changed routine and a sentence for a new one, until each is let go of", async () => {
  answerFetch(({ path }) =>
    path === "/api/gate/routines" ? routinesView() : undefined
  )
  const press = (name: string) =>
    act(() => {
      const button = [...container.querySelectorAll("button")].find((one) =>
        one.textContent.startsWith(name)
      )
      if (button === undefined) throw new Error(`no ${name}`)
      button.click()
    })
  await show(<RoutinesThing params={{ routine: rentNote.id }} size="card" />)
  press("alert me")
  expect(unsaved.size).toBe(0)
  press("Show it quietly")
  press("All routines")
  expect(unsaved.size).toBe(1)
  press("Note to the landlord")
  press("Discard")
  expect(unsaved.size).toBe(0)
  press("All routines")
  press("New routine")
  type("textarea", "Every Friday, look up what waits")
  expect(unsaved.size).toBe(1)
  press("All routines")
  expect(unsaved.size).toBe(0)
})

test("a memory being written, until the box is empty again", async () => {
  memoriesCore()
  await show(<MemoriesCard params={{}} size="card" />)
  expect(unsaved.size).toBe(0)
  type("input", "I like tea")
  expect(unsaved.size).toBe(1)
  type("input", "")
  expect(unsaved.size).toBe(0)
})

test("a provider's key, until it was sent and the field is empty again", async () => {
  await show(
    <KeyForm
      vendor="openai"
      busy={false}
      problemId={undefined}
      onSign={() => Promise.resolve()}
      onCancel={() => undefined}
    />
  )
  expect(unsaved.size).toBe(0)
  type('input[type="password"]', "example-key-0000")
  expect(unsaved.size).toBe(1)
  await act(async () => {
    container.querySelector("form")?.requestSubmit()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(unsaved.size).toBe(0)
})
