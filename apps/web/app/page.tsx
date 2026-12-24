import { ChatShell } from "@/components/chat-shell"
import { devPanelEnabled } from "@/lib/dev-panel/enabled"

// The commit is this process's, set when the stack started it, so the page is rendered per request.
export const dynamic = "force-dynamic"

export default function Page() {
  return (
    <ChatShell
      facts={{
        runningCommit: process.env["EIDO_RUNNING_COMMIT"],
        devPanel: devPanelEnabled(),
      }}
    />
  )
}
