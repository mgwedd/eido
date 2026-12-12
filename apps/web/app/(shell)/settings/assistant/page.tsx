import type { Metadata } from "next"

import { AssistantAccessView } from "@/components/assistant-access-view"

export const metadata: Metadata = { title: "Claude access" }

export default function Page() {
  return <AssistantAccessView />
}
