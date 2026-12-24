"use client"

import { Info } from "lucide-react"
import * as React from "react"

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@eido/ui/components/tooltip"

/**
 * A 44px info button that explains something in place of text on the page. It opens on hover and
 * on keyboard focus. A tap, a click or Enter keeps it open until the next one, Escape, or a press
 * somewhere else. A screen reader hears the text as the button's description, open or not.
 */
function InfoTip({ label, children }: { label: string; children: string }) {
  const id = React.useId()
  const [open, setOpen] = React.useState(false)
  const [kept, setKept] = React.useState(false)
  const show = (next: boolean, keep: boolean) => {
    setOpen(next)
    setKept(next && keep)
  }
  return (
    <Tooltip
      open={open}
      onOpenChange={(next, { reason }) => {
        if (!next && kept && reason === "trigger-hover") return
        show(next, kept)
      }}
    >
      <TooltipTrigger
        type="button"
        aria-label={label}
        aria-describedby={id}
        closeOnClick={false}
        onClick={() => show(!kept, true)}
        className="-my-2 -mr-2 inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Info aria-hidden className="size-4" />
      </TooltipTrigger>
      <span id={id} hidden>
        {children}
      </span>
      <TooltipContent aria-hidden>{children}</TooltipContent>
    </Tooltip>
  )
}

export { InfoTip }
