"use client"

import { DocumentsView } from "@/components/documents-view"
import type { ThingProps } from "@/components/things/context"

export default function DocumentsCard({ params, size }: ThingProps) {
  const { entity, source, q } = params
  return (
    <DocumentsView
      key={JSON.stringify([entity, source, q])}
      initialEntity={entity}
      initialSource={source}
      initialQuery={q}
      size={size}
    />
  )
}
