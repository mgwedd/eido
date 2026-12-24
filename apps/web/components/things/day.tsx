"use client"

import { TodayView } from "@/components/needs-you"
import type { ThingProps } from "@/components/things/context"

export default function DayCard({ params, size }: ThingProps) {
  return <TodayView size={size} entity={params["entity"]} />
}
