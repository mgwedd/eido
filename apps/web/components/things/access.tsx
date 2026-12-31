"use client"

import AccessCard from "@/components/access/access-card"
import { AssistantListening } from "@/components/assistant-listening"
import type { ThingProps } from "@/components/things/context"

/**
 * The rules, and under them the emails whose replies are heard. The editor draws its own edges, so
 * it takes the card's whole width.
 */
export default function AccessThing({ params, size }: ThingProps) {
  return (
    <div className="-mx-4 -mb-4 overflow-clip rounded-b-2xl">
      <AccessCard params={params} size={size} />
      <div className="border-t px-4 py-3 empty:hidden">
        <AssistantListening size={size} />
      </div>
    </div>
  )
}
