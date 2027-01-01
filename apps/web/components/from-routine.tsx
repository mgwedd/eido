import Link from "next/link"

import type { GateIntentRoutine } from "@eido/schemas"
import { Exact } from "@/components/exact"
import { sinceLast } from "@/lib/queue/routine"
import { thingHref } from "@/lib/things"

/** Which routine a waiting change is from, with the way to it, and what is to know of its last one. */
export function FromRoutine({
  routine,
  now,
}: {
  routine: GateIntentRoutine
  now: Date
}) {
  const { id, name } = routine
  const last = sinceLast(routine, now)
  return (
    <p className="text-sm break-words text-muted-foreground">
      From your routine{" "}
      <Link
        href={thingHref("routines", { routine: id })}
        // The padding makes it easy to hit and moves no line: it stands in a sentence.
        className="py-3 text-foreground underline underline-offset-4"
      >
        <Exact>{name}</Exact>
      </Link>
      .{last === undefined ? "" : ` ${last}`}
    </p>
  )
}
