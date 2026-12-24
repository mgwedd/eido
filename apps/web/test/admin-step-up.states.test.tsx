// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, test } from "vitest"
import { StepUpPromptBody, type PromptState } from "../components/admin-step-up"
import { describeStates } from "./render-states"

const body = (state: PromptState) => () => (
  <StepUpPromptBody state={state} onConfirm={() => {}} onCancel={() => {}} />
)
const action = "Restart core and llama"
const change = {
  kind: "sign" as const,
  action: "Seal the Proton Bridge password",
  fields: [["Pin", "ab12 cd34"]] as const,
  payloadHash: "f00d".repeat(16),
}

describeStates("step-up prompt", [
  {
    state: "confirm",
    render: body({ kind: "elevate", action, phase: "idle" }),
    role: "status",
    message: "Changes like this stay unlocked for 5 minutes.",
  },
  {
    state: "waiting for the passkey",
    render: body({ kind: "elevate", action, phase: "waiting" }),
    role: "status",
    message: "Waiting for your passkey…",
  },
  {
    state: "step-up ended",
    render: body({ kind: "elevate", action, phase: "expired" }),
    role: "status",
    message:
      "Your 5 minutes ended. Nothing changed. Confirm again to restart core and llama.",
  },
  {
    state: "refused",
    render: body({ kind: "elevate", action, phase: "refused" }),
    role: "alert",
    message: "The passkey was not accepted. Nothing changed.",
  },
  {
    state: "sign a change",
    render: body({ ...change, phase: "idle" }),
    role: "status",
    message: null,
  },
  {
    state: "signing",
    render: body({ ...change, phase: "waiting" }),
    role: "status",
    message: "Waiting for your passkey…",
  },
  {
    state: "take something away",
    render: body({
      kind: "tap",
      action: "Remove this key",
      fields: [["Vendor", "example"]],
      phase: "idle",
    }),
    role: "status",
    message: null,
  },
])

test("a change to sign shows what it does, and its exact values one press away", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  await act(async () =>
    root.render(
      body({
        ...change,
        details: [["Google client ID", "client.example.invalid"]],
        phase: "idle",
      })()
    )
  )
  const shown = () =>
    [...container.querySelectorAll("dl > *")].map((cell) => cell.textContent)
  expect(shown()).toEqual(["Pin", "ab12 cd34"])
  const fold = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Exact values"
  )
  await act(async () => fold?.click())
  expect(shown()).toEqual([
    "Pin",
    "ab12 cd34",
    "Google client ID",
    "client.example.invalid",
    "Fingerprint",
    "f00d".repeat(16),
  ])
  act(() => root.unmount())
  container.remove()
})
