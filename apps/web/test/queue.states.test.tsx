// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { afterEach, vi } from "vitest"
import { QueueView } from "../components/queue-view"
import { mailPayload, mailPrepared, mailQueued } from "./fixtures/queue"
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

const reachability = vi.hoisted(() => {
  const state: { value: "reachable" | "unreachable" } = { value: "reachable" }
  return state
})
vi.mock("../components/reachability", () => ({
  useReachability: () => reachability.value,
}))

const signApproval = vi.hoisted(() => vi.fn())
vi.mock(
  "../lib/approval/sign",
  async (importOriginal: () => Promise<object>) => ({
    ...(await importOriginal()),
    signApproval,
  })
)

afterEach(() => {
  vi.useRealTimers()
  signApproval.mockReset()
  reachability.value = "reachable"
})

const HASH = createHash("sha256").update(mailPayload).digest("hex")
const WRONG_HASH = "0".repeat(64)

type Gate = {
  intents?: "none" | "unreachable" | "never"
  payload?: "ok" | "failed" | "hash-mismatch"
  history?: "ok" | "failed"
}

/** Routes the gate calls the queue makes; the default is one approvable card. */
function route({ intents, payload, history }: Gate = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.endsWith("/passkey/status"))
        return Promise.resolve(
          Response.json({ enrolled: true, sessionExpiresAt: null })
        )
      if (url.endsWith("/approvals")) {
        if (intents === "never") return new Promise<Response>(() => {})
        if (intents === "unreachable")
          return Promise.resolve(new Response(null, { status: 503 }))
        return Promise.resolve(
          Response.json({ intents: intents === "none" ? [] : mailQueued })
        )
      }
      if (url.endsWith("/nonce"))
        return Promise.resolve(
          payload === "failed"
            ? new Response(null, { status: 503 })
            : Response.json(
                mailPrepared(payload === "hash-mismatch" ? WRONG_HASH : HASH)
              )
        )
      if (url.endsWith("/history"))
        return Promise.resolve(
          history === "failed"
            ? new Response(null, { status: 503 })
            : Response.json({ intentId: "intent-a", entries: [] })
        )
      return Promise.resolve(new Response(null, { status: 404 }))
    })
  )
}

const render = (gate?: Gate) => () => {
  route(gate)
  return <QueueView />
}

const approveButton = (container: HTMLElement) =>
  [...container.querySelectorAll("article button")].find(
    (button) =>
      button.textContent?.startsWith("Send") && !button.hasAttribute("disabled")
  )

function trigger(container: HTMLElement, text: string): HTMLElement {
  const button = [
    ...container.querySelectorAll<HTMLElement>("article button"),
  ].find((candidate) => candidate.textContent?.startsWith(text))
  if (button === undefined) throw new Error(`no "${text}" button`)
  return button
}

const waitForApprove = (container: HTMLElement) =>
  waitUntil(
    () => approveButton(container) !== undefined,
    "approval card did not finish loading"
  )

/** Clicks Send. The card is loaded by `settle`; `describeStates` runs this inside `act` and flushes the stubbed passkey outcome after it. */
function sign(container: HTMLElement): Promise<void> {
  const button = approveButton(container)
  if (!(button instanceof HTMLElement)) throw new Error("no Send button")
  button.click()
  return Promise.resolve()
}

const withPasskey = (outcome: () => unknown, gate?: Gate) => () => {
  signApproval.mockImplementation(outcome)
  return render(gate)()
}

const refused = (code: string, message: string) => () =>
  Promise.resolve({ ok: false, error: { code, message } })

/** Waits until the row's own region is rendered; the row's assertion then checks its role and message. */
const waitForRegion = (selector: string) => (container: HTMLElement) =>
  waitUntil(
    () => container.querySelector(selector) !== null,
    `no element matching ${selector} rendered`
  )

describeStates("Queue", [
  {
    state: "loading",
    render: render({ intents: "never" }),
    role: "status",
    message: "Loading what waits for you…",
  },
  {
    state: "empty",
    render: render({ intents: "none" }),
    settle: waitForRegion('[tabindex="-1"] > [role="status"]'),
    role: "status",
    selector: '[tabindex="-1"] > [role="status"]',
    message: "Nothing is waiting",
  },
  {
    state: "gate unreachable",
    render: render({ intents: "unreachable" }),
    settle: waitForRegion('[role="alert"]'),
    role: "alert",
    message: "Couldn't load what waits for you.",
  },
  {
    state: "payload failed",
    render: render({ payload: "failed" }),
    settle: waitForRegion('[role="alert"]'),
    role: "alert",
    message: "Couldn't read what it would do.",
  },
  {
    state: "payload hash mismatch",
    render: render({ payload: "hash-mismatch" }),
    settle: waitForRegion('[role="alert"]'),
    role: "alert",
    message: "This is not what the gate stored. Nothing was signed or sent.",
  },
  {
    state: "history failed",
    render: render({ history: "failed" }),
    settle: async (container) => {
      await waitForApprove(container)
      act(() => trigger(container, "You asked").click())
      await waitForRegion('[role="alert"]')(container)
    },
    role: "alert",
    message: "Couldn't load the history.",
  },
  {
    state: "signing",
    render: withPasskey(() => new Promise(() => {})),
    settle: waitForApprove,
    interact: sign,
    role: "status",
    selector: "article [data-slot=trace-line][role=status]",
    message: "Waiting for your passkey",
  },
  {
    state: "passkey cancelled",
    render: withPasskey(refused("cancelled", "The prompt was dismissed.")),
    settle: waitForApprove,
    interact: sign,
    role: "status",
    selector: "article [data-slot=trace-line][role=status]",
    message: "Cancelled. Nothing was sent.",
  },
  {
    state: "verification failed",
    render: withPasskey(refused("verification_failed", "Refused.")),
    settle: waitForApprove,
    interact: sign,
    role: "alert",
    selector: "article [data-slot=trace-line][role=alert]",
    message: "Signature refused. The gate logged this. Nothing was sent.",
  },
  {
    state: "approved",
    render: () => {
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(new Date(2026, 9, 18, 9, 5))
      return withPasskey(() => Promise.resolve({ ok: true, value: {} }))()
    },
    settle: waitForApprove,
    interact: sign,
    role: "status",
    selector: "[data-decided] [role=status]",
    message: "Approved, 9:05 AM",
  },
  {
    state: "already decided",
    render: withPasskey(refused("already_decided", "Already decided.")),
    settle: waitForApprove,
    interact: sign,
    role: "status",
    selector: "[data-decided] [role=status]",
    message: "Already decided",
  },
  {
    state: "offline",
    render: () => {
      reachability.value = "unreachable"
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(new Date(2026, 9, 18, 9, 5))
      return render()()
    },
    settle: waitForRegion("[data-card-keys] > [data-slot=trace-line]"),
    role: "status",
    selector: "[data-card-keys] > [data-slot=trace-line]",
    message:
      "Can't reach your Mac, so nothing here can be approved. This is from 9:05 AM.",
  },
])
