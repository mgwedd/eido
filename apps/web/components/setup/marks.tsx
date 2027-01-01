import type * as React from "react"

import { cn } from "@eido/ui/lib/utils"
import { Dot, type Mark } from "@/components/things/marks"

// The marks of the cards that show steps, by the same rule as every other card.

const LINE: Record<Mark, string> = {
  so: "border-t-2 border-flow",
  busy: "animate-pulse border-t-2 border-flow motion-reduce:animate-none",
  waits: "border-t-2 border-dashed border-wait",
  stopped: "border-t-2 border-destructive",
  past: "border-t-2 border-border",
  next: "border-t-2 border-dashed border-muted-foreground",
}

/** A quiet line in pieces, one for each step. `label` says where it stands, unless words beside it do. */
function StepLine({
  marks,
  label,
}: {
  marks: readonly Mark[]
  label?: string
}) {
  return (
    <div
      {...(label === undefined
        ? { "aria-hidden": true }
        : { role: "img", "aria-label": label })}
      className="flex gap-1"
    >
      {marks.map((mark, index) => (
        <span
          key={index}
          data-mark={mark}
          className={cn("h-0 min-w-1 flex-1", LINE[mark])}
        />
      ))}
    </div>
  )
}

/**
 * A mark in a column of its own, as high as one line: what stands beside it lines up whatever the
 * mark is, and the mark stays with the first line of longer words.
 */
function Bullet({ mark }: { mark: Mark }) {
  return (
    <span className="flex h-[1lh] w-3.5 shrink-0 items-center justify-center">
      <Dot mark={mark} />
    </span>
  )
}

/** The one sentence a card is about, with its mark. With a `ref` it can be given the keyboard. */
function Headline({
  mark,
  children,
  ref,
}: {
  mark: Mark
  children: string
  ref?: React.Ref<HTMLHeadingElement>
}) {
  return (
    <h3
      ref={ref}
      tabIndex={-1}
      className="flex min-w-0 items-start gap-2.5 font-heading text-base font-medium outline-none"
    >
      <Bullet mark={mark} />
      <span className="min-w-0">{children}</span>
    </h3>
  )
}

/**
 * A button as wide as its words, and higher when they need a second line: on a narrow phone, or
 * with large text.
 */
const PRESS =
  "h-auto min-h-11 max-w-full shrink self-start px-4 py-2 text-left whitespace-normal aria-disabled:opacity-50"

export { Bullet, Headline, PRESS, StepLine }
