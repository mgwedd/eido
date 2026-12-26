// @vitest-environment happy-dom
import type { CoreApiCatchUp } from "@eido/schemas"
import { vi } from "vitest"
import InboxCard from "../components/things/inbox"
import { finished, inbox, sortStatus } from "./fixtures/inbox"
import {
  FakeInbox,
  control,
  coreError,
  has,
  step,
  stubPasskey,
} from "./inbox-stub"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string
    children: React.ReactNode
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

const CLEAR = "Clear 4,812 emails with passkey"

const card = (
  data: CoreApiCatchUp,
  prepare: (server: FakeInbox) => void = () => {}
) =>
  function render() {
    const server = new FakeInbox(data)
    stubPasskey()
    prepare(server)
    return <InboxCard params={{}} size="card" />
  }

const shows = (text: string) => (container: HTMLElement) =>
  waitUntil(
    () => container.textContent?.includes(text) === true,
    `"${text}" never came: ${container.textContent ?? ""}`
  )

/** Presses Clear and waits for what the card then says. */
const cleared = (text: string) => async (container: HTMLElement) => {
  await waitUntil(() => has(container, CLEAR), "the button never came")
  await step(() => control(container, CLEAR).click())
  await shows(text)(container)
}

const batch = "[data-sort] [role=status]"

describeStates("inbox card", [
  {
    state: "loading",
    render: () => <InboxCard params={{}} size="card" />,
    role: "status",
    message: "Loading your inbox…",
  },
  {
    state: "core unreachable",
    render: () => <InboxCard params={{}} size="card" />,
    fetch: { kind: "network-failure" },
    role: "alert",
    message: "Couldn't load your inbox.",
  },
  {
    state: "no mail account",
    render: card(inbox({ state: "none", accounts: [], groups: [] })),
    settle: shows("No mail"),
    role: "status",
    message: "No mail account is connected.",
  },
  {
    state: "reading",
    render: card(
      inbox({
        state: "reading",
        progress: { done: 1_204, total: 5_424 },
        groups: [],
      })
    ),
    settle: shows("1,204 of 5,424"),
    role: "status",
    message: "Reading your inbox",
  },
  {
    state: "sorting, with groups that can be used",
    render: card(
      inbox({ state: "sorting", progress: { done: 40, total: 300 } })
    ),
    settle: shows(CLEAR),
    role: "status",
    message: "Still sorting",
  },
  {
    state: "empty",
    render: card(
      inbox({
        accounts: inbox().accounts.map((account) => ({ ...account, inbox: 0 })),
        groups: [],
      })
    ),
    settle: shows("empty"),
    role: "status",
    message: "Inbox is empty",
  },
  {
    state: "waiting for the passkey",
    render: () => {
      const element = card(inbox())()
      stubPasskey(() => new Promise(() => {}))
      return element
    },
    settle: cleared("Waiting for your passkey"),
    role: "status",
    message: "Waiting for your passkey",
  },
  {
    state: "passkey closed",
    render: () => {
      const element = card(inbox())()
      stubPasskey(() => Promise.reject(new Error("NotAllowedError")))
      return element
    },
    settle: cleared("Cancelled."),
    role: "status",
    message: "Cancelled. Nothing was cleared.",
  },
  {
    state: "running",
    render: card(inbox(), (server) =>
      server.has(sortStatus("s", { state: "running", done: 1_300 }))
    ),
    settle: shows("1,300 of 4,812"),
    role: "status",
    selector: batch,
    message: "Clearing Proton Mail, 25% done",
  },
  {
    state: "paused",
    render: card(inbox(), (server) =>
      server.has(sortStatus("s", { state: "paused", done: 1_300 }))
    ),
    settle: shows("Waiting for"),
    role: "status",
    selector: batch,
    message: "Waiting for Proton Mail",
  },
  {
    state: "undoing",
    render: card(inbox(), (server) =>
      server.has(
        sortStatus("s", { state: "undoing", done: 4_812, undone: 2_500 })
      )
    ),
    settle: shows("Putting back 2,500 of 4,812"),
    role: "status",
    selector: batch,
    message: "Putting mail back in Proton Mail, 50% done",
  },
  {
    state: "done",
    render: card(inbox(), (server) => {
      server.onApproved = () => {
        server.sorts.set("sort-1", finished("sort-1"))
      }
    }),
    settle: cleared("4,800 cleared"),
    role: "status",
    selector: batch,
    message: "Proton Mail: 4,800 cleared, 12 left as they were",
  },
  {
    state: "gate unreachable while a batch is known",
    render: card(inbox(), (server) => {
      server.listed = ["s"]
      server.answer("GET /api/gate/mail/sort/s", "offline")
    }),
    settle: shows("Can't reach"),
    role: "alert",
    message: "Can't reach eido. Trying again.",
  },
  {
    state: "gate unreachable, so a batch could be there unseen",
    render: card(inbox(), (server) => {
      server.answer("GET /api/gate/mail/sort", "offline")
    }),
    settle: shows("Can't reach"),
    role: "alert",
    message: "Can't reach eido. Trying again.",
  },
  {
    state: "connector paused",
    render: card(inbox(), (server) => {
      server.answer(
        "POST /api/core/catch-up/clear",
        coreError(409, "connector_paused")
      )
    }),
    settle: cleared("Nothing was cleared"),
    role: "alert",
    message:
      "A mail account is paused or needs its new setup approved. Nothing was cleared.",
  },
  {
    state: "gate unreachable from core",
    render: card(inbox(), (server) => {
      server.answer(
        "POST /api/core/catch-up/clear",
        coreError(503, "gate_unavailable")
      )
    }),
    settle: cleared("Nothing was cleared"),
    role: "alert",
    message: "Can't reach eido. Nothing was cleared.",
  },
  {
    state: "too many proposals this hour",
    render: card(inbox(), (server) => {
      server.answer(
        "POST /api/core/catch-up/clear",
        coreError(429, "rate_limited")
      )
    }),
    settle: cleared("Nothing was cleared"),
    role: "alert",
    message: "eido is busy. Try again in a few minutes. Nothing was cleared.",
  },
  {
    state: "connection lost on Clear",
    render: card(inbox(), (server) => {
      server.answer("POST /api/core/catch-up/clear", "offline")
    }),
    settle: cleared("Nothing was cleared"),
    role: "alert",
    message: "Can't reach eido. Nothing was cleared.",
  },
  {
    state: "refused by the gate, as when the access rules close it",
    render: card(inbox(), (server) => {
      server.answer(
        "POST /api/core/catch-up/clear",
        coreError(422, "gate_refused")
      )
    }),
    settle: cleared("Nothing was cleared"),
    role: "alert",
    message:
      "eido refused this. One sender or more in these groups may be set to “Change nothing” for eido. Nothing was cleared.",
  },
  {
    state: "refused for another reason",
    render: card(inbox(), (server) => {
      server.answer(
        "POST /api/core/catch-up/clear",
        new Response("oops", { status: 500 })
      )
    }),
    settle: cleared("Nothing was cleared"),
    role: "alert",
    message: "eido could not prepare this. Nothing was cleared.",
  },
])
