"use client"

import { AdminStatusView } from "@/components/admin-status-view"
import { AdminProvider } from "@/components/admin-step-up"
import type { ThingProps } from "@/components/things/context"

export default function HealthCard({ size }: ThingProps) {
  return (
    <AdminProvider>
      <AdminStatusView size={size} />
    </AdminProvider>
  )
}
