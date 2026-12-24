// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, vi } from "vitest"
import { QueueView } from "../components/queue-view"
import {
  press,
  ready,
  stubBatchGate,
  tick,
  type BatchGate,
} from "./batch-gate-stub"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string
    children: React.ReactNode
  }) => <a href={href}>{children}</a>,
}))

const signBatch = vi.hoisted(() => vi.fn())
vi.mock(
  "../lib/approval/batch",
  async (importOriginal: () => Promise<object>) => ({
    ...(await importOriginal()),
    signBatch,
  })
)

afterEach(() => {
  signBatch.mockReset()
})

const render = (gate?: BatchGate, outcome?: () => Promise<unknown>) => () => {
  stubBatchGate(gate)
  signBatch.mockImplementation(outcome ?? (() => new Promise(() => {})))
  return <QueueView />
}

async function step(action: () => void) {
  await act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const until = (container: HTMLElement, text: string) =>
  waitUntil(() => ready(container, text), `"${text}" never became ready`)

async function opened(container: HTMLElement) {
  await until(container, "Approve several")
  await step(() => press(container, "Approve several"))
}

/** Batch mode with both eligible proposals ticked. */
async function selected(container: HTMLElement) {
  await opened(container)
  await step(() => press(container, "Select all"))
}

/** Asks for the review of a batch whose payloads cannot be prepared, and waits for the reason. */
async function reviewRefused(container: HTMLElement) {
  await selected(container)
  await step(() => press(container, "Review 2"))
  await waitUntil(
    () => container.querySelector('[role="alert"]') !== null,
    "no reason was shown"
  )
}

async function reviewing(container: HTMLElement) {
  await selected(container)
  await step(() => press(container, "Review 2"))
  await until(container, "Approve 2 with passkey")
}

async function signed(container: HTMLElement) {
  await reviewing(container)
  await step(() => press(container, "Approve 2 with passkey"))
}

const approved = (second: "executed" | "failed") => () =>
  Promise.resolve({
    status: "approved",
    result: {
      state: "approved",
      nudge: false,
      items: [
        { intentId: "todo-1", execution: "executed" },
        { intentId: "reminder-2", execution: second },
      ],
    },
  })

const batch = 'section[aria-label="Batch approval"]'

describeStates("Queue batch approval", [
  {
    state: "nothing ticked yet",
    render: render(),
    settle: opened,
    role: "status",
    selector: `${batch} [role=status]`,
    message: "Choose 2 or more",
  },
  {
    state: "selecting",
    render: render(),
    settle: selected,
    role: "status",
    selector: `${batch} [role=status]`,
    message: "2 of 2 selected",
  },
  {
    state: "too few selected",
    render: render(),
    settle: async (container) => {
      await selected(container)
      await step(() => tick(container, "todo-1"))
    },
    role: "status",
    selector: `${batch} [role=status]`,
    message: "Choose 2 or more",
  },
  {
    state: "loading the payloads",
    render: render({ nonce: "never" }),
    settle: async (container) => {
      await selected(container)
      await step(() => press(container, "Review 2"))
    },
    role: "status",
    selector: `${batch} ul ~ [role=status]`,
    message: "Loading the payloads…",
  },
  {
    state: "gate unreachable",
    render: render({ nonce: "unreachable" }),
    settle: reviewRefused,
    role: "alert",
    message: "Couldn't reach the gate. Nothing was approved.",
  },
  {
    state: "payload hash mismatch",
    render: render({ nonce: "hash-mismatch" }),
    settle: reviewRefused,
    role: "alert",
    message:
      "A payload hash does not match what the gate stored (Things · Add a to-do). Nothing was signed.",
  },
  {
    state: "reviewing",
    render: render(),
    settle: reviewing,
    role: "status",
    selector: `${batch} h2`,
    message: "Review 2 proposals",
  },
  {
    state: "signing",
    render: render(),
    settle: signed,
    role: "status",
    message: "Waiting for your passkey",
  },
  {
    state: "signing cancelled",
    render: render({}, () => Promise.resolve({ status: "cancelled" })),
    settle: signed,
    role: "status",
    message: "Signing cancelled · nothing was sent",
  },
  {
    state: "all approved and run",
    render: render({}, approved("executed")),
    settle: signed,
    role: "status",
    selector: `${batch} [role=status]`,
    message: "Approved 2.",
  },
  {
    state: "partial failure",
    render: render({}, approved("failed")),
    settle: signed,
    role: "alert",
    message: "Approved 2. 1 did not run.",
  },
  {
    state: "refused",
    render: render({}, () =>
      Promise.resolve({
        status: "refused",
        reason: "stale",
        intentId: "reminder-2",
      })
    ),
    settle: signed,
    role: "alert",
    message:
      "A proposal was opened again after you reviewed it. Review it again. (Buy stamps) Nothing was approved.",
  },
  {
    state: "answer lost",
    render: render({}, () => Promise.resolve({ status: "unconfirmed" })),
    settle: signed,
    role: "alert",
    message:
      "The gate's answer did not arrive, so the proposals may or may not be approved. Check the queue and Activity before trying again. Nothing runs twice.",
  },
])
