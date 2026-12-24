"use client"

import { AdminDevView } from "@/components/admin-dev-view"
import type { ThingProps } from "@/components/things/context"
import { useServerFacts } from "@/components/things/server-facts"

export default function DevCard({ size }: ThingProps) {
  const { devPanel } = useServerFacts()
  return devPanel ? <AdminDevView size={size} /> : null
}
