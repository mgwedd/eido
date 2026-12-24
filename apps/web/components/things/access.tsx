"use client"

import AccessCard from "@/components/access/access-card"
import type { ThingProps } from "@/components/things/context"

/** The editor draws its own edges, so it takes the card's whole width. */
export default function AccessThing({ params, size }: ThingProps) {
  return (
    <div className="-mx-4 -mb-4 overflow-clip rounded-b-2xl">
      <AccessCard params={params} size={size} />
    </div>
  )
}
