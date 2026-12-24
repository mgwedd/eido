import { count } from "@/lib/inbox/words"

/** A dashed ring: this waits for the owner. */
export function WaitDot() {
  return (
    <span
      aria-hidden
      className="size-3.5 shrink-0 rounded-full border-2 border-dashed border-approval-foreground"
    />
  )
}

/** The inbox as one bar: what stays is solid, what Clear takes out is not. */
export function InboxBar({ stay, leave }: { stay: number; leave: number }) {
  return (
    <div className="flex flex-col gap-2">
      <div aria-hidden className="flex h-2.5 gap-0.5">
        {stay > 0 ? (
          <span
            className="min-w-1 rounded-full bg-foreground"
            style={{ flexGrow: stay }}
          />
        ) : null}
        {leave > 0 ? (
          <span
            className="min-w-1 rounded-full bg-muted-foreground/30"
            style={{ flexGrow: leave }}
          />
        ) : null}
      </div>
      <p className="flex justify-between gap-3 text-sm text-muted-foreground tabular-nums">
        <span>{count(stay)} stay</span>
        {leave > 0 ? <span>{count(leave)} to clear</span> : null}
      </p>
    </div>
  )
}
