"use client"

import { RepliesView } from "@/components/replies-view"
import type { ThingProps } from "@/components/things/context"

export default function RepliesCard({ params, size }: ThingProps) {
  const { entity, doc } = params
  // Another conversation named while the card is up opens as if the card were new.
  return (
    <RepliesView
      key={[entity, doc].join(" ")}
      initialEntity={entity}
      initialDoc={doc}
      size={size}
    />
  )
}
