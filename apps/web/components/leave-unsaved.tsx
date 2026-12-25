"use client"

import { Button } from "@eido/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@eido/ui/components/dialog"
import type { CardEntry } from "@/lib/chat-log"
import { thingOf } from "@/lib/things"

const listed = new Intl.ListFormat("en-US", { type: "conjunction" })

/** Asked before a conversation is left with something in its cards not saved. */
export function LeaveUnsaved({
  cards,
  onStay,
  onLeave,
}: {
  /** The cards it is in; none, and nothing is asked. */
  cards: readonly CardEntry[]
  onStay: () => void
  onLeave: () => void
}) {
  const names = [...new Set(cards.map(({ kind }) => thingOf(kind).title))]
  return (
    <Dialog
      open={cards.length > 0}
      onOpenChange={(open) => {
        if (!open) onStay()
      }}
    >
      <DialogContent role="alertdialog" showCloseButton={false}>
        <DialogTitle>Leave without saving?</DialogTitle>
        <DialogDescription>
          What you changed in {listed.format(names)} is not saved.
        </DialogDescription>
        <DialogFooter>
          <Button variant="outline" className="min-h-11" onClick={onStay}>
            Stay
          </Button>
          <Button variant="destructive" className="min-h-11" onClick={onLeave}>
            Leave
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
