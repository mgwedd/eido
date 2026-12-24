import { cn } from "@eido/ui/lib/utils"
import { Dot, type Mark } from "@/components/things/marks"

// The marks of the cards that show steps, by the same rule as every other card.

const LINE: Record<Mark, string> = {
  so: "border-t-2 border-flow",
  busy: "animate-pulse border-t-2 border-flow motion-reduce:animate-none",
  waits: "border-t-2 border-dashed border-wait",
  stopped: "border-t-2 border-destructive",
  past: "border-t-2 border-border",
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
    <h3 className="flex items-center gap-2.5 font-heading text-base font-medium">
      <Dot mark={mark} />
      {children}
    </h3>
  )
}

export { Headline, StepLine }
