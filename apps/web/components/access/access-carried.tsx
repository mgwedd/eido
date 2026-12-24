import type { GateAccessView } from "@eido/schemas"
import { kindAction } from "@/lib/today"

const SAID = {
  2: "Claude still does these without asking",
  1: "Claude can still ask to do these",
} as const

/**
 * To-do changes that still do as an earlier setting said, though the to-do rule says less. On the
 * screen and never in a tooltip: without it the rule would read as if it were the whole answer.
 */
export function AccessCarried({
  carried = [],
  ends,
}: {
  carried: GateAccessView["carried"]
  /** What puts an end to it, from where this is shown. */
  ends: string
}) {
  if (carried.length === 0) return null
  return (
    <div className="flex flex-col gap-1 text-sm">
      {([2, 1] as const).map((act) => {
        const kinds = carried.filter((one) => one.act === act)
        return kinds.length === 0 ? null : (
          <p key={act}>
            {SAID[act]}, from your earlier settings:{" "}
            {kinds.map(({ kind }) => kindAction(kind)).join(", ")}.
          </p>
        )
      })}
      <p className="text-muted-foreground">{ends}</p>
    </div>
  )
}
