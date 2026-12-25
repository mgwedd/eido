"use client"

import { TodayView } from "@/components/needs-you"
import type { ThingProps } from "@/components/things/context"

export default function DayCard({ params, size }: ThingProps) {
  const { entity } = params
  // Another business named while the card is up opens as if the card were new.
  return <TodayView key={entity ?? ""} size={size} entity={entity} />
}
