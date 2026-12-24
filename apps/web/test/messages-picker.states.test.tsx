// @vitest-environment happy-dom
import { vi } from "vitest"
import {
  MessagesPickerBody,
  MessagesPickerView,
  type PickerState,
} from "../components/messages-picker-view"
import { clearMessagesDraft, saveMessagesDraft } from "@/lib/messages-draft"
import { entries, now, pendingDraft, signedList } from "./fixtures/messages"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

const noop = () => undefined

const body =
  (state: PickerState, compact = false) =>
  () => (
    <MessagesPickerBody
      state={state}
      compact={compact}
      label="passkey"
      now={now}
      onToggle={noop}
      onRetry={noop}
      onReview={noop}
    />
  )

const ready = (over: Partial<Extract<PickerState, { status: "ready" }>> = {}) =>
  ({
    status: "ready",
    entries: entries.conversations,
    selected: new Set(signedList.conversations),
    pending: false,
    saved: false,
    ...over,
  }) satisfies PickerState

/** The page against a reader that answers `response`; the row waits until the list left loading. */
function reader(response: () => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(response()))
  )
  return <MessagesPickerView />
}

const loaded = (container: HTMLElement) =>
  waitUntil(
    () => container.querySelector('[aria-busy="true"]') === null,
    "the picker never left loading"
  )

describeStates("Messages conversation picker", [
  {
    state: "loading",
    render: () => <MessagesPickerView />,
    role: "status",
    selector: '[role="status"][aria-label="Loading conversations"]',
    message: null,
  },
  {
    state: "empty",
    render: () => reader(() => Response.json({ conversations: [] })),
    settle: loaded,
    role: "status",
    message: "No conversations found on this Mac",
  },
  {
    state: "Full Disk Access missing",
    render: () =>
      reader(() =>
        Response.json(
          { code: "auth_failed", message: "no access" },
          { status: 502 }
        )
      ),
    settle: loaded,
    role: "alert",
    message:
      "Full Disk Access is missing The Messages reader cannot open the Messages database. Grant it on the Mac in System Settings › Privacy & Security.",
  },
  {
    state: "reader unreachable",
    render: () =>
      reader(() =>
        Response.json({ code: "unavailable", message: "down" }, { status: 502 })
      ),
    settle: loaded,
    role: "alert",
    message: "The Messages reader on the Mac is not answering.",
  },
  {
    state: "populated, nothing changed",
    render: body(ready()),
    role: "status",
    selector: '[data-region="messages-changes"]',
    message: "No changes",
  },
  {
    state: "populated, with changes",
    render: body(
      ready({ selected: new Set(["chat-0001", "chat-0002", "chat-0006"]) })
    ),
    role: "status",
    selector: '[data-region="messages-changes"]',
    message: "2 to add · 1 to remove",
  },
  {
    state: "populated on a phone",
    render: body(ready({ selected: new Set(["chat-0001"]) }), true),
    role: "status",
    selector: '[data-region="messages-changes"]',
    message: "0 to add · 1 to remove",
  },
  {
    state: "pending",
    render: body(
      ready({ selected: new Set(pendingDraft.conversations), pending: true })
    ),
    role: "status",
    selector: '[data-slot="alert-title"]',
    message: "A change is waiting for your passkey",
  },
  {
    state: "pending change summary",
    render: body(
      ready({ selected: new Set(pendingDraft.conversations), pending: true })
    ),
    role: "status",
    selector: '[data-slot="alert-description"]',
    message: "2 to add · 1 to remove. Nothing changes until you sign.",
  },
  {
    state: "pending from the kept draft",
    render: () => {
      saveMessagesDraft(pendingDraft)
      return reader(() => Response.json(entries))
    },
    settle: async (container) => {
      await loaded(container)
      clearMessagesDraft()
    },
    role: "status",
    selector: '[data-slot="alert-description"]',
    message: "2 to add · 1 to remove. Nothing changes until you sign.",
  },
  {
    state: "saved",
    render: body(ready({ saved: true })),
    role: "status",
    selector: '[data-region="messages-saved"]',
    message: "Allowed conversations updated.",
  },
])
