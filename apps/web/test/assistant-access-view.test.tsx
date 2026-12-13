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
