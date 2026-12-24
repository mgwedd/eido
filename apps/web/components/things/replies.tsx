"use client"

import { RepliesView } from "@/components/replies-view"
import type { ThingProps } from "@/components/things/context"

export default function RepliesCard({ params }: ThingProps) {
  return <RepliesView initialEntity={params["entity"]} />
}
