import { notFound } from "next/navigation"

import { AdminDevView } from "@/components/admin-dev-view"
import { devPanelEnabled } from "@/lib/dev-panel/enabled"

export const dynamic = "force-dynamic"

export default function Page() {
  if (!devPanelEnabled()) notFound()
  return <AdminDevView />
}
