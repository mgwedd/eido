"use client"

import { Info } from "lucide-react"
import * as React from "react"

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@eido/ui/components/tooltip"
import { cn } from "@eido/ui/lib/utils"

/**
 * A 44px info button whose tooltip holds an explanation, so the screen does not have to. It opens
 * on hover, on keyboard focus and on a tap, and a screen reader reads it as the button's
 * description. What a signature opens never goes in here: that stays on the screen.
 */
function InfoTip({
  label,
  children,
  className,
}: {
  label: string
  children: string
  className?: string
}) {
  const id = React.useId()
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger
          delay={0}
          closeOnClick={false}
          aria-label={label}
          aria-describedby={id}
          onClick={(event) =>
            // Hover has opened it for a mouse already, so only a finger or a key puts it away.
            setOpen(
              (shown) =>
                !shown ||
                ("pointerType" in event.nativeEvent &&
                  event.nativeEvent.pointerType === "mouse")
            )
          }
          className={cn(
            "-my-2 -mr-2 inline-flex size-11 shrink-0 items-center justify-center rounded-lg align-middle text-muted-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
            className
          )}
        >
          <Info aria-hidden className="size-4" />
        </TooltipTrigger>
        <TooltipContent>{children}</TooltipContent>
      </Tooltip>
      <span id={id} hidden>
        {children}
      </span>
    </>
  )
}

export { InfoTip }
