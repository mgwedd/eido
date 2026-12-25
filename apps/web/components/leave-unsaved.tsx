"use client"

import { Button } from "@eido/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@eido/ui/components/dialog"

const listed = new Intl.ListFormat("en-US", { type: "conjunction" })

/** Asked before a conversation or the session is left with something in its cards not saved. */
export function LeaveUnsaved({
  names,
  leave,
  onStay,
  onLeave,
}: {
  /** The cards it is in; none, and nothing is asked. */
  names: readonly string[]
  leave: "Leave" | "Sign out"
  onStay: () => void
  onLeave: () => void
}) {
  return (
    <Dialog
      open={names.length > 0}
      onOpenChange={(open) => {
        if (!open) onStay()
      }}
    >
      <DialogContent role="alertdialog" showCloseButton={false}>
        <DialogTitle>{leave} without saving?</DialogTitle>
        <DialogDescription>
          What you changed in {listed.format(names)} is not saved.
        </DialogDescription>
        <DialogFooter>
          <Button variant="outline" className="min-h-11" onClick={onStay}>
            Stay
          </Button>
          <Button variant="destructive" className="min-h-11" onClick={onLeave}>
            {leave}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
