// @vitest-environment happy-dom
import { ChatProvider, type Chat } from "../components/ask-chat"
import ChatsCard from "../components/things/chats"
import { MAIN_THREAD } from "../lib/ask-threads"
import { describeStates } from "./render-states"

const render = (threadsRead: Chat["threadsRead"]) => (
  <ChatProvider
    value={{
      threads: [MAIN_THREAD],
      threadsRead,
      threadId: MAIN_THREAD.id,
      selectThread: () => {},
      reloadThreads: () => {},
      focusBox: () => {},
      signOut: () => {},
    }}
  >
    <ChatsCard params={{}} size="card" />
  </ChatProvider>
)

describeStates("Past chats designed states", [
  {
    state: "loading the list",
    render: () => render("loading"),
    role: "status",
    message: "Loading chats…",
  },
  {
    state: "the list could not be read",
    render: () => render("error"),
    role: "alert",
    message: "Couldn't load your chats.",
  },
])
