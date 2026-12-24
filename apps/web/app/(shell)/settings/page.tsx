import { SettingsView } from "@/components/settings-view"

// The commit is this process's, set when the stack started it, so the page is rendered per request.
export const dynamic = "force-dynamic"

export default function Page() {
  return <SettingsView runningCommit={process.env["EIDO_RUNNING_COMMIT"]} />
}
