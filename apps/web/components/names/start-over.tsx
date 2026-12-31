"use client"

import * as React from "react"

import { Button } from "@eido/ui/components/button"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { READERS } from "@/lib/names/shown"

/** Gives every reader new stand-ins. It only takes away, so a tap is enough, asked for twice. */
export function StartOver({
  sure,
  busy,
  locked,
  onSure,
  onConfirm,
}: {
  /** The first press was made, so the second is asked for. */
  sure: boolean
  busy: boolean
  /** Something else in the card is under way. */
  locked: boolean
  onSure: (sure: boolean) => void
  onConfirm: () => Promise<void>
}) {
  const cancel = React.useRef<HTMLButtonElement>(null)
  const start = React.useRef<HTMLButtonElement>(null)
  /** Cancel was pressed, so the focus goes back. After a reset it goes to what was said. */
  const back = React.useRef(false)
  React.useEffect(() => {
    if (sure) cancel.current?.focus()
    else if (back.current) start.current?.focus()
    back.current = false
  }, [sure])
  return (
    <>
      <p className="text-sm">
        Starting over gives everyone hidden a new stand-in. {READERS} can&apos;t
        use the old ones after that.
      </p>
      {sure ? (
        <div className="flex flex-wrap gap-2">
          <ConfirmButton
            strength="tap"
            action="Yes, start over"
            variant="destructive"
            busy={busy}
            className="min-h-11"
            onConfirm={onConfirm}
          />
          <Button
            ref={cancel}
            variant="outline"
            className="min-h-11"
            disabled={busy}
            onClick={() => {
              back.current = true
              onSure(false)
            }}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <Button
          ref={start}
          variant="outline"
          className="min-h-11 self-start"
          disabled={locked}
          onClick={() => onSure(true)}
        >
          Start over
        </Button>
      )}
    </>
  )
}
