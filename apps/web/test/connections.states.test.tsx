// @vitest-environment happy-dom
import type { ComponentProps, ReactNode } from "react"
import { vi } from "vitest"
import {
  ConnectionsBody,
  type ConnectionsState,
} from "../components/connections-view"
import type { ConnectorActions } from "../components/connector-sign-in"
import type { ConnectionsData } from "../lib/connections"
import {
  connector,
  data,
  driveSet,
  passSet,
  TODAY,
} from "./fixtures/connections"
import { gmailNoEntity, macOfflineConnectors } from "./fixtures/connectors"
import { data as conversations } from "./fixtures/messages"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

const never = () => Promise.reject(new Error("not used by a state row"))
const actions: ConnectorActions = {
  sealBridge: never,
  changePin: never,
  sealSimpleFin: never,
  prepareGoogle: never,
  startGoogle: never,
  connect: never,
  remove: () => undefined,
  repinned: () => undefined,
}
const body =
  (
    state: ConnectionsState,
    more: Partial<ComponentProps<typeof ConnectionsBody>> = {}
  ) =>
  () => (
    <ConnectionsBody
      state={state}
      notice={null}
      actions={actions}
      size="card"
      today={TODAY}
      onRetry={() => undefined}
      {...more}
    />
  )
const ready = (
  from: ConnectionsData,
  more?: Partial<ComponentProps<typeof ConnectionsBody>>
) => body({ status: "ready", data: from }, more)

const signedOutOnMac = ["things", "apple-eventkit", "files"].map((name) =>
  connector(name, { unavailable: "session_unavailable" })
)
const COUNT = '[data-slot="count"]'
const WHY = '[data-slot="connection-why"]'

describeStates("Connections", [
  {
    state: "loading",
    render: body({ status: "loading" }),
    role: "status",
    message: "Loading connections…",
  },
  {
    state: "gate unreachable",
    render: body({ status: "unreachable" }),
    role: "alert",
    message: "The Mac did not answer, so the connections cannot be shown.",
  },
  {
    state: "error",
    render: body({ status: "error" }),
    role: "alert",
    message: "Could not read the connections from the gate.",
  },
  {
    state: "nothing connected yet",
    render: ready(data()),
    role: "status",
    selector: COUNT,
    message: "0 of 10 connected",
  },
  {
    state: "some connected, Proton's two among them",
    render: ready(
      data({
        connectors: [connector("gmail")],
        pass: { status: "ready", view: passSet },
        drive: { status: "ready", view: driveSet },
      })
    ),
    role: "status",
    selector: COUNT,
    message: "3 of 10 connected",
  },
  {
    state: "the Mac is offline",
    render: ready(data({ connectors: [...macOfflineConnectors] })),
    role: "status",
    selector: '[data-slot="offline-notice"]',
    message: "Your Mac is offline. Eido catches up by itself when it is back.",
  },
  {
    state: "signed out on the Mac",
    render: ready(data({ connectors: signedOutOnMac })),
    role: "status",
    selector: '[data-slot="session-notice"]',
    message:
      "Things, Apple Calendar & Reminders and Local folders come back when you sign in on the Mac.",
  },
  {
    state: "back from Google, connected",
    render: ready(data({ connectors: [connector("drive")] }), {
      notice: { role: "status", text: "Drive connected." },
      only: "drive",
    }),
    role: "status",
    message: "Drive connected.",
  },
  {
    state: "back from Google, denied",
    render: ready(data(), {
      notice: {
        role: "alert",
        text: "Drive was not connected. Google sign-in was denied.",
      },
    }),
    role: "alert",
    message: "Drive was not connected. Google sign-in was denied.",
  },
  {
    state: "Messages reader not configured",
    render: ready(data({ gate: { messagesReader: "not_configured" } }), {
      asked: "messages",
    }),
    role: "status",
    selector: WHY,
    message: "The Messages reader is not installed on the Mac.",
  },
  {
    state: "Messages reader not answering",
    render: ready(data({ gate: { messagesReader: "unreachable" } }), {
      asked: "messages",
    }),
    role: "status",
    selector: WHY,
    message: "The Messages reader on the Mac is not answering.",
  },
  {
    state: "accounts that count as nothing: the choices load",
    render: ready(
      data({ connectors: [connector("gmail")], sync: [gmailNoEntity] })
    ),
    role: "status",
    selector: '[data-slot="entity-question-status"]',
    message: "Loading the choices…",
  },
  {
    state: "accounts that count as nothing: the choices cannot be read",
    render: ready(
      data({ connectors: [connector("gmail")], sync: [gmailNoEntity] })
    ),
    fetch: { kind: "network-failure" },
    settle: (container) =>
      waitUntil(
        () => container.querySelector('[role="alert"]') !== null,
        "the question never reported the choices as unreadable"
      ),
    role: "alert",
    selector: '[data-slot="entity-question-status"]',
    message: "The choices could not be loaded.",
  },
  {
    state: "the allowed folders cannot be read",
    render: ready(data({ connectors: [connector("files")], roots: null })),
    role: "alert",
    message: "Could not read the allowed folders from the gate.",
  },
  {
    state: "nobody chosen for Messages yet",
    render: () => (
      <ConversationsAnswer>
        {ready(data({ connectors: [connector("messages")] }))()}
      </ConversationsAnswer>
    ),
    settle: (container) =>
      waitUntil(
        () => container.textContent?.includes("chosen yet") === true,
        "the conversations never loaded"
      ),
    role: "status",
    selector: 'section [role="status"]',
    message: "Nobody is chosen yet.",
  },
  {
    state: "the conversations cannot be read",
    render: ready(data({ connectors: [connector("messages")] })),
    fetch: { kind: "network-failure" },
    role: "alert",
    message: "The conversations could not be read.",
  },
])

/** A reader with conversations of which none is open, whatever is asked. */
function ConversationsAnswer({ children }: { children: ReactNode }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json({
          ...conversations,
          conversations: conversations.conversations.filter(
            ({ open }) => open === null
          ),
        })
      )
    )
  )
  return children
}
