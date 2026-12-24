"use client"

import { DocumentViewer } from "@/components/document-viewer"
import type { ThingProps } from "@/components/things/context"

function whole(value: string | undefined): number | undefined {
  const parsed = Number.parseInt(value ?? "", 10)
  return Number.isFinite(parsed) ? parsed : undefined
}

export default function DocumentCard({ params, size }: ThingProps) {
  return (
    <DocumentViewer
      key={params["id"]}
      sha256={params["id"] ?? ""}
      start={whole(params["start"])}
      end={whole(params["end"])}
      page={whole(params["page"])}
      line={whole(params["line"])}
      from={params["from"]}
      size={size}
    />
  )
}
