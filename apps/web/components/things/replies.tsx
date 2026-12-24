"use client"

import { RepliesView } from "@/components/replies-view"
import type { ThingProps } from "@/components/things/context"

export default function RepliesCard({ params, size }: ThingProps) {
  const { entity } = params
  return <RepliesView key={entity} initialEntity={entity} size={size} />
}
