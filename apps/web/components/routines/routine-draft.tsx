"use client"

import * as React from "react"

import type { CoreApiRoutineDraft, GateRoutine } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import type { Write } from "@/components/routines/routine-body"
import { UnsavedRoutine } from "@/components/routines/routine-new"
import { RoutinesState, Unverified } from "@/components/routines/routines-state"
import { MarkedLine } from "@/components/routines/step-result"
import { useRoutineSave } from "@/components/routines/use-routine-save"
import { useOpenThing } from "@/components/things/context"
import { useNow } from "@/hooks/use-now"
import { useRoutines, type Routines } from "@/hooks/use-routines"
import { momentInWords } from "@/lib/routines/dates"
import { startOf } from "@/lib/routines/edit"
import { comingRuns } from "@/lib/routines/runs"

/** What stands in the card's place once the routine is on. */
function TurnedOn({
  routine,
  timezone,
  now,
}: {
  routine: GateRoutine
  timezone: string
  now: Date
}) {
  const open = useOpenThing()
  const line = React.useRef<HTMLParagraphElement>(null)
  React.useEffect(() => line.current?.focus(), [])
  const [next] = comingRuns(routine, { timezone, now, count: 1 })
  return (
    <MarkedLine
      mark="so"
      title={
        <p ref={line} role="status" tabIndex={-1} className="outline-none">
          {`${routine.name} is on.`}
        </p>
      }
    >
      {next === undefined ? null : (
        <p className="text-sm text-muted-foreground">
          {`It runs next on ${momentInWords(next, timezone)}.`}
        </p>
      )}
      <Button
        variant="outline"
        className="mt-1 min-h-11"
        onClick={() => open("routines", { routine: routine.id })}
      >
        Open the routine
      </Button>
    </MarkedLine>
  )
}

function Draft({
  draft,
  routines,
}: {
  draft: CoreApiRoutineDraft
  routines: Routines
}) {
  const now = useNow()
  const saver = useRoutineSave(routines)
  const [write, setWrite] = React.useState<Write>(() => startOf(draft))
  const [made, setMade] = React.useState<GateRoutine>()
  if (made !== undefined)
    return <TurnedOn routine={made} timezone={routines.timezone} now={now} />
  return (
    <UnsavedRoutine
      write={write}
      routines={routines}
      saver={saver}
      now={now}
      onWrite={setWrite}
      onSaved={setMade}
    >
      <Unverified view={routines.view} />
      {draft.routine === undefined ? (
        <p className="text-sm text-muted-foreground">
          That does not say what to do and when to do it again. Fill in the
          blanks here.
        </p>
      ) : null}
    </UnsavedRoutine>
  )
}

/**
 * A routine drafted from the owner's sentence, wherever that was said: they check it, fill in what
 * it still asks, try it and turn it on. Nothing is saved before that.
 */
export function RoutineDraft({ draft }: { draft: CoreApiRoutineDraft }) {
  const { load, retry } = useRoutines()
  return load.status === "ready" ? (
    <Draft draft={draft} routines={load.routines} />
  ) : (
    <RoutinesState load={load} onRetry={retry} />
  )
}
