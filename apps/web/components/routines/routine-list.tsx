"use client"

import * as React from "react"
import { Plus } from "lucide-react"

import {
  whenInWords,
  type GateRoutineInForce,
  type GateRoutineSuggestion,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { SaveNotice } from "@/components/access/access-bar"
import { ReadProblem } from "@/components/day-section"
import { Exact } from "@/components/exact"
import { ListNote } from "@/components/list-parts"
import type { RoutineSaver } from "@/components/routines/use-routine-save"
import {
  MarkColumn,
  ThingRow,
  ThingRows,
  type Mark,
} from "@/components/things/marks"
import type { Routines } from "@/hooks/use-routines"
import { nextInWords } from "@/lib/routines/dates"
import { MAX_ROUTINES } from "@/lib/routines/edit"
import { standingOf, type CoreRoutine } from "@/lib/routines/runs"
import { capital, SUGGESTED_WORDS } from "@/lib/routines/shown"

function Row({
  id,
  mark,
  name,
  detail,
  side,
  onOpen,
}: {
  id: string
  mark: Mark
  name: string
  detail: string
  side: string
  onOpen: () => void
}) {
  return (
    <li className="relative">
      <ThingRow
        mark={<MarkColumn mark={mark} />}
        title={
          <button
            type="button"
            data-routine={id}
            className="text-left [overflow-wrap:anywhere] outline-none after:absolute after:inset-x-0 after:inset-y-0.5 after:rounded-lg hover:underline hover:underline-offset-4 focus-visible:after:ring-2 focus-visible:after:ring-ring"
            onClick={onOpen}
          >
            <Exact>{name}</Exact>
          </button>
        }
        detail={detail}
      >
        <span
          className={cn(
            "max-w-24 shrink-0 text-right text-sm text-muted-foreground @sm:max-w-none",
            mark === "waits" && "text-wait",
            mark === "stopped" && "text-destructive"
          )}
        >
          {side}
        </span>
      </ThingRow>
    </li>
  )
}

/** What stands at the end of a routine's row: how it is, or when it runs next. */
function sideWords(
  { state }: ReturnType<typeof standingOf>,
  { routine }: GateRoutineInForce,
  core: CoreRoutine | undefined,
  timezone: string,
  now: Date
): string {
  switch (state.is) {
    case "waits":
      return state.count === 1 ? "1 waits" : `${String(state.count)} wait`
    case "paused":
      return "Paused"
    case "ended":
      return "Ended"
    case "stopped":
      return "Did not run"
    case "on":
      if (core?.next !== undefined)
        return nextInWords(new Date(core.next), timezone, now)
      return routine.when.type === "mail"
        ? "When it comes"
        : routine.when.type === "bill" && core !== undefined
          ? "When one is due"
          : ""
  }
}

/** Every routine: what Claude suggests first, then the owner's, each with how it stands. */
export function RoutineList({
  routines,
  saver,
  now,
  unsaved,
  onSuggested,
  onRoutine,
  onNew,
}: {
  routines: Routines
  saver: RoutineSaver
  now: Date
  /** Whether it has changes the owner has not saved. */
  unsaved: (id: string) => boolean
  onSuggested: (suggestion: GateRoutineSuggestion) => void
  onRoutine: (id: string) => void
  onNew: () => void
}) {
  const { view, runs, timezone, refresh } = routines
  const full = view.routines.length >= MAX_ROUTINES
  return (
    <>
      <SaveNotice notice={saver.notice} />
      {runs === null ? (
        <ReadProblem
          text="When they run could not be read."
          onRetry={refresh}
        />
      ) : null}
      {view.suggested.length + view.routines.length === 0 ? (
        <ListNote>No routines yet.</ListNote>
      ) : (
        <ThingRows aria-label="Routines">
          {view.suggested.map((suggestion) => (
            <Row
              key={suggestion.id}
              id={suggestion.id}
              mark="waits"
              name={suggestion.routine.name}
              detail={`${SUGGESTED_WORDS}.`}
              side="Look"
              onOpen={() => onSuggested(suggestion)}
            />
          ))}
          {view.routines.map((held) => {
            const { id, name, when } = held.routine
            const core = runs?.routines.find((one) => one.id === id)
            const standing = standingOf(held, core, view.proposals)
            return (
              <Row
                key={id}
                id={id}
                mark={standing.mark}
                name={name}
                detail={capital(whenInWords(when))}
                side={
                  unsaved(id)
                    ? "Not saved"
                    : sideWords(standing, held, core, timezone, now)
                }
                onOpen={() => onRoutine(id)}
              />
            )
          })}
        </ThingRows>
      )}
      {full ? (
        <p className="text-sm text-muted-foreground">
          {`There is room for ${String(MAX_ROUTINES)} routines. Delete one to make a new one.`}
        </p>
      ) : (
        <Button className="min-h-11 self-start" onClick={onNew}>
          <Plus aria-hidden data-icon="inline-start" />
          New routine
        </Button>
      )}
    </>
  )
}
