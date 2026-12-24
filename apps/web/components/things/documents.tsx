"use client"

import { DocumentsView } from "@/components/documents-view"
import type { ThingProps } from "@/components/things/context"

export default function DocumentsCard({ params }: ThingProps) {
  return (
    <DocumentsView
      initialEntity={params["entity"]}
      initialSource={params["source"]}
    />
  )
}
