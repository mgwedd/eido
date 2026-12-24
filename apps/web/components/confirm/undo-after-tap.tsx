"use client"

import * as React from "react"

import { UndoControl } from "@/components/undo-control"
import { intentIdOf, loadAudit, type AuditEntry } from "@/lib/activity"

/**
 * Undo for a step the owner just tapped. The gate says whether it can be undone: this reads the
 * newest page of the audit log and shows nothing until that says so.
 */
export function UndoAfterTap({
  intentId,
  onSignedOut,
}: {
  intentId: string
  onSignedOut: () => void
}) {
  const [undo, setUndo] = React.useState<AuditEntry["undo"]>("none")
  const [reads, setReads] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    void loadAudit(controller.signal).then((load) => {
      if (controller.signal.aborted || load.status !== "ready") return
      setUndo(
        load.entries.find(
          (entry) => intentIdOf(entry) === intentId && entry.undo !== "none"
        )?.undo ?? "none"
      )
    })
    return () => controller.abort()
  }, [intentId, reads])
  return (
    <UndoControl
      executionId={intentId}
      projection={undo}
      onSettled={() => setReads((n) => n + 1)}
      onSignedOut={onSignedOut}
    />
  )
}
