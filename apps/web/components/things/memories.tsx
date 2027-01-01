"use client"

import { MemoriesView } from "@/components/memories/memories-view"
import type { ThingProps } from "@/components/things/context"

export default function MemoriesCard({ size }: ThingProps) {
  return <MemoriesView size={size} />
}
