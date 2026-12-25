// @vitest-environment happy-dom
import { ListeningList } from "../components/assistant-listening"
import type { BarNotice } from "../components/access/access-bar"
import type { ListeningLoad } from "../lib/assistant-listening"
import { listeningView, plotConversation } from "./fixtures/assistant-listening"
import { describeStates } from "./render-states"

const list = (load: ListeningLoad, notice: BarNotice | null = null) => (
  <ListeningList
    load={load}
    notice={notice}
    onStop={() => Promise.resolve()}
    onRetry={() => undefined}
  />
)

describeStates("email replies that are heard", [
  {
    state: "gate unreachable",
    render: () => list({ status: "unreachable" }),
    role: "alert",
    message: "Couldn’t load the replies Claude hears. eido did not answer.",
  },
  {
    state: "error",
    render: () => list({ status: "error" }),
    role: "alert",
    message: "Couldn’t load the replies Claude hears.",
  },
  {
    state: "what was stopped does not verify",
    render: () =>
      list({
        status: "ready",
        view: listeningView({ verified: false, conversations: [] }),
      }),
    role: "alert",
    message:
      "eido can’t verify what you stopped, or your rules. Until it can, no replies are heard.",
  },
  {
    state: "one was stopped",
    render: () =>
      list(
        {
          status: "ready",
          view: listeningView({ conversations: [plotConversation] }),
        },
        {
          role: "status",
          text: "Stopped. New replies in that conversation are not heard.",
        }
      ),
    role: "status",
    message: "Stopped. New replies in that conversation are not heard.",
  },
])
