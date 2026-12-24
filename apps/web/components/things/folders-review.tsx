"use client"

import { FolderReviewView } from "@/components/folder-review-view"
import type { ThingProps } from "@/components/things/context"

export default function FoldersReviewCard({ params }: ThingProps) {
  return <FolderReviewView edited={params["list"] === "edited"} />
}
