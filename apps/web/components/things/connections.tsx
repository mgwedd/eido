"use client"

import { AdminProvider } from "@/components/admin-step-up"
import { ConnectionsView } from "@/components/connections-view"
import type { ThingProps } from "@/components/things/context"

export default function ConnectionsCard({ params, size }: ThingProps) {
  return (
    <AdminProvider>
      <ConnectionsView
        // Opened again at another connection, it starts there.
        key={params["connector"]}
        params={params}
        size={size}
      />
    </AdminProvider>
  )
}
