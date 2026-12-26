// @vitest-environment happy-dom
import type { TranscriptState } from "../components/ask-threads"
import { MAIN_THREAD, type Thread } from "../lib/ask-threads"
import { AskScreenAt } from "./ask-screen"
import { describeStates } from "./render-states"

const rental: Thread = {
  id: "conv-rental",
  name: "Rental taxes",
  scope: { collectionId: "col-rental", documentCount: 14 },
  archived: false,
  lastActivityAt: "2030-10-16T08:00:00Z",
}
const archived: Thread = {
  id: "conv-old",
  name: "Old lease",
  scope: { collectionId: "col-old", documentCount: 1 },
  archived: true,
  lastActivityAt: "2029-03-02T08:00:00Z",
}

function render(thread: Thread, transcript: TranscriptState) {
  return <AskScreenAt thread={thread} transcript={transcript} />
}

const stored = [
  {
    id: "t1",
    role: "user",
    text: "Which roof invoices did I pay?",
    cites: false,
  },
  { id: "t2", role: "assistant", text: "Two, both in March.", cites: true },
] as const

describeStates("Ask threads designed states", [
  {
    state: "loading the conversation",
    selector: '[role="status"][aria-label="Loading the chat"]',
    render: () => render(rental, { status: "loading" }),
    role: "status",
    message: null,
  },
  {
    state: "conversation failed to load",
    render: () => render(rental, { status: "error" }),
    role: "alert",
    message: "Couldn't load this chat.",
  },
  {
    state: "main thread, nothing asked yet",
    render: () => render(MAIN_THREAD, { status: "ready", turns: [] }),
    role: "status",
    message: "Ask about your mail, calendar and files.",
  },
  {
    state: "bound thread, nothing asked yet",
    render: () => render(rental, { status: "ready", turns: [] }),
    role: "status",
    message: "Ask about your mail, calendar and files.",
  },
  {
    state: "archived thread with history",
    render: () => render(archived, { status: "ready", turns: stored }),
    role: "status",
    message: "Archived. You can read this chat, not add to it.",
  },
])
