"use client"

import { Info } from "lucide-react"
import * as React from "react"

import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTrigger,
} from "@eido/ui/components/popover"

/**
 * Help behind a small button: hover or tab to it to look, press or tap it to have it read out.
 * `label` says what it explains; the text is one or two short sentences.
 */
function InfoTip({ label, children }: { label: string; children: string }) {
  const id = React.useId()
  const [open, setOpen] = React.useState(false)
  /** Tab opened it, so the focus stays on the button until it is pressed. */
  const peeking = React.useRef(false)
  const button = React.useRef<HTMLButtonElement>(null)
  const popup = React.useRef<HTMLDivElement>(null)

  // Nothing says when the button has scrolled out of the chat, or of a dialog, but this.
  React.useEffect(() => {
    if (!open || button.current === null) return
    const watch = new IntersectionObserver((entries) => {
      if (entries.at(-1)?.isIntersecting === false) setOpen(false)
    })
    watch.observe(button.current)
    return () => watch.disconnect()
  }, [open])

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        const pressed = peeking.current && details.reason === "trigger-press"
        peeking.current = false
        if (!pressed) return setOpen(next)
        // It is open already: with the focus on it, a screen reader reads it out.
        details.cancel()
        popup.current?.focus({ preventScroll: true })
      }}
    >
      <PopoverTrigger
        ref={button}
        openOnHover
        aria-label={label}
        aria-describedby={open ? id : undefined}
        onKeyUp={(event) => {
          // The key that brought the focus here, not one pressed here.
          if (event.key !== "Tab" || event.altKey || event.metaKey) return
          peeking.current = true
          setOpen(true)
        }}
        onKeyDown={(event) => {
          if (event.key !== "Tab" || !peeking.current) return
          peeking.current = false
          setOpen(false)
        }}
        className="relative inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none after:absolute after:-inset-3 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 data-popup-open:text-foreground"
      >
        <Info aria-hidden className="size-4" />
      </PopoverTrigger>
      <PopoverContent
        ref={popup}
        aria-label={label}
        initialFocus={() => (peeking.current ? false : popup.current)}
        className="w-fit max-w-[min(18rem,var(--available-width))] px-4 py-3"
      >
        <PopoverDescription id={id} className="text-popover-foreground">
          {children}
        </PopoverDescription>
      </PopoverContent>
    </Popover>
  )
}

export { InfoTip }
