"use client"

import { CollectionsView } from "@/components/collections-view"
import type { ThingProps } from "@/components/things/context"

export default function CollectionsCard({ params }: ThingProps) {
  return <CollectionsView selectedId={params["collection"]} />
}
