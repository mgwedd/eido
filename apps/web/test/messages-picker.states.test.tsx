// @vitest-environment happy-dom
import type { GateMessagesConversations } from "@eido/schemas"
import { vi } from "vitest"
import {
  MessagesPicker,
  MessagesPickerView,
} from "../components/messages-picker-view"
import { clearMessagesDraft, saveMessagesDraft } from "@/lib/messages-draft"
import {
  data,
  many,
  now,
  pendingDraft,
  ruleDraft,
  signedList,
} from "./fixtures/messages"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }))

const noop = () => undefined

const picker =
  (over: Partial<React.ComponentProps<typeof MessagesPicker>> = {}) =>
  () => (
    <MessagesPicker
      data={data}
      now={now}
      onDraft={noop}
      onNames={noop}
      onReview={noop}
      {...over}
    />
  )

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

const CHANGES = '[data-region="messages-changes"]'
const everyone = many(1500)
const unnamed: GateMessagesConversations = { ...data, contacts: "not_asked" }

describeStates("Messages picker", [
  {
    state: "loading",
    render: () => <MessagesPickerView />,
    role: "status",
    selector: '[role="status"][aria-label="Loading conversations"]',
    message: null,
  },
  {
    state: "empty",
    render: () => reader(() => Response.json({ ...data, conversations: [] })),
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
    render: picker(),
    role: "status",
    selector: CHANGES,
    message: "No changes",
  },
  {
    state: "populated, with changes",
    render: picker({ draft: pendingDraft }),
    role: "status",
    selector: CHANGES,
    message: "2 to open · 1 to close",
  },
  {
    state: "the rule turned on",
    render: picker({ draft: ruleDraft }),
    role: "status",
    selector: CHANGES,
    message: "3 to open · 1 to close",
  },
  {
    state: "only the rule changes",
    render: picker({
      data: {
        ...data,
        allowlist: { conversations: ["chat-friend"] },
        conversations: data.conversations.filter(
          (entry) => entry.conversation.guid === "chat-friend"
        ),
      },
      draft: { conversations: [], everyoneWrittenTo: true },
    }),
    role: "status",
    selector: CHANGES,
    message: "Only the rule changes",
  },
  {
    state: "more people than Eido reads at once",
    render: picker({
      data: everyone,
      draft: { conversations: [], everyoneWrittenTo: true },
    }),
    role: "status",
    selector: CHANGES,
    message: "1000 to open",
  },
  {
    state: "names could not be asked for",
    render: picker({ data: unnamed, names: "failed" }),
    role: "alert",
    message: "Could not ask for names. Try again.",
  },
  {
    state: "a kept edit after a reload",
    render: () => {
      saveMessagesDraft(pendingDraft)
      return reader(() => Response.json(data))
    },
    settle: async (container) => {
      await loaded(container)
      clearMessagesDraft()
    },
    role: "status",
    selector: CHANGES,
    message: "2 to open · 1 to close",
  },
  {
    state: "nothing chosen yet",
    render: picker({
      data: { ...data, allowlist: { conversations: [] } },
      draft: signedList,
    }),
    role: "status",
    selector: CHANGES,
    message: "2 to open",
  },
])
