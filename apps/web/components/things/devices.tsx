"use client"

import { AdminProvider } from "@/components/admin-step-up"
import { DevicesView } from "@/components/devices-view"
import type { ThingProps } from "@/components/things/context"

export default function DevicesCard({ size }: ThingProps) {
  return (
    <AdminProvider>
      <DevicesView size={size} />
    </AdminProvider>
  )
}
