"use client"

import { FolderEditorView } from "@/components/folder-editor-view"
import { OneConnection } from "@/components/one-connection"
import type { ThingProps } from "@/components/things/context"

export default function FoldersCard({ size }: ThingProps) {
  if (size === "card") return <OneConnection id="files" />
  return <FolderEditorView />
}
