import { cn } from "@eido/ui/lib/utils"

/**
 * One rule for every mark: solid neutral is so (and pulses while it is being done), dashed orange
 * waits for the person, red has stopped, an empty ring is not in use. The words beside a mark say the same, so it is hidden from
 * a screen reader.
 */
export type Mark = "so" | "busy" | "waits" | "stopped" | "off"

const PULSE = "animate-pulse motion-reduce:animate-none"

const DOT: Record<Mark, string> = {
  so: "bg-foreground/70",
  busy: `bg-foreground/70 ${PULSE}`,
  waits: "border border-dashed border-approval-foreground",
  stopped: "bg-destructive",
  off: "border border-muted-foreground/50",
}

function Dot({ mark }: { mark: Mark }) {
  return (
    <span
      aria-hidden
      data-mark={mark}
      className={cn("inline-block size-2.5 shrink-0 rounded-full", DOT[mark])}
    />
  )
}

const LINE: Record<Mark, string> = {
  so: "border-t-2 border-foreground/70",
  busy: `border-t-2 border-foreground/70 ${PULSE}`,
  waits: "border-t-2 border-dashed border-approval-foreground",
  stopped: "border-t-2 border-destructive",
  off: "border-t-2 border-border",
}

/** A quiet line in pieces, one for each step. `label` says where it stands. */
function StepLine({ marks, label }: { marks: readonly Mark[]; label: string }) {
  return (
    <div role="img" aria-label={label} className="flex gap-1">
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

/** The one sentence a card is about, with its mark. */
function Headline({ mark, children }: { mark: Mark; children: string }) {
  return (
    <h3 className="flex items-baseline gap-2.5 font-heading text-lg font-medium">
      <Dot mark={mark} />
      {children}
    </h3>
  )
}

export { Dot, Headline, StepLine }
