"use client"

import { AdminProvider } from "@/components/admin-step-up"
import { ConnectionsView } from "@/components/connections-view"

/** The short card of a thing that is one connection: how it stands and what it may read. */
export function OneConnection({ id }: { id: string }) {
  return (
    <AdminProvider>
      <ConnectionsView params={{}} size="card" only={id} />
    </AdminProvider>
  )
}
