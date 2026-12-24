"use client"

import { CollectionsView } from "@/components/collections-view"
import type { ThingProps } from "@/components/things/context"

export default function CollectionsCard({ params, size }: ThingProps) {
  const { collection } = params
  return (
    <CollectionsView key={collection} selectedId={collection} size={size} />
  )
}
