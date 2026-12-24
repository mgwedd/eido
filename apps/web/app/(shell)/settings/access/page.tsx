import type { Metadata } from "next"

import { AccessView } from "@/components/access/access-view"

export const metadata: Metadata = { title: "Who gets what" }

export default function Page() {
  return <AccessView />
}
