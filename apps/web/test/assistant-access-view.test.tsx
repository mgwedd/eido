// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test } from "vitest"
import { AssistantAccessScreen } from "../components/assistant-access-view"
import { draftFromView } from "../lib/assistant-access"
import { accessView } from "./fixtures/assistant-access"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

beforeEach(() => {
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
})

const noop = () => {}
const NOTE = "Its connector is off, so Claude does not see this tool yet."

test("marks a tool whose eido connector is off, and only that tool", () => {
  const view = {
    ...accessView,
    tools: accessView.tools.map((tool) =>
      tool.name === "things_list"
        ? { ...tool, connectorOff: true as const }
        : tool
    ),
  }
  act(() => {
    root.render(
      <AssistantAccessScreen
        load={{ status: "ready", view }}
        draft={draftFromView(view)}
        onToggle={noop}
        onApproval={noop}
        onSave={noop}
        onRetry={noop}
      />
    )
  })
  const text = container.textContent ?? ""
  expect(text.split(NOTE)).toHaveLength(2)
  const row = [...container.querySelectorAll("li")].find((item) =>
    item.textContent?.includes("Things list")
  )
  expect(row?.textContent).toContain(NOTE)
})

test("offers running without asking only where the gate allows it, and reports the choice", () => {
  const view = {
    ...accessView,
    tools: [
      ...accessView.tools.map((tool) =>
        tool.name === "propose_things_todo"
          ? { ...tool, autoAllowed: true as const, approval: "auto" as const }
          : tool
      ),
      {
        name: "propose_reminder",
        title: "Propose a reminder",
        description: "Proposes a new reminder for the owner to approve.",
        group: "proposals" as const,
        sensitivity: "low" as const,
        readOnly: false,
        defaultEnabled: true,
        enabled: true,
        approval: "each" as const,
      },
    ],
  }
  const chosen: [string, string][] = []
  act(() => {
    root.render(
      <AssistantAccessScreen
        load={{ status: "ready", view }}
        draft={draftFromView(view)}
        onToggle={noop}
        onApproval={(name, approval) => chosen.push([name, approval])}
        onSave={noop}
        onRetry={noop}
      />
    )
  })
  const select = (title: string) => {
    const found = container.querySelector<HTMLSelectElement>(
      `select[aria-label="How ${title} is approved"]`
    )
    if (found === null) throw new Error(`no select for ${title}`)
    return found
  }
  const labels = (element: HTMLSelectElement) =>
    [...element.options].map((option) => option.textContent)
  const things = select("Propose a Things to-do")
  expect(labels(things)).toEqual([
    "Ask for my passkey each time",
    "Follow my permission tiers",
    "Run without asking",
  ])
  expect(things.value).toBe("auto")
  expect(labels(select("Propose a reminder"))).toEqual([
    "Ask for my passkey each time",
    "Follow my permission tiers",
  ])
  act(() => {
    things.value = "each"
    things.dispatchEvent(new Event("change", { bubbles: true }))
  })
  act(() => {
    things.value = "auto"
    things.dispatchEvent(new Event("change", { bubbles: true }))
  })
  expect(chosen).toContainEqual(["propose_things_todo", "auto"])
})
