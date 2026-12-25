"use client"

import * as React from "react"
import { Ellipsis } from "lucide-react"

import {
  localParts,
  type CoreApiRoutines,
  type GateRoutine,
  type GateRoutineInForce,
  type GateRoutinesView,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { ReadProblem } from "@/components/day-section"
import { RoutineBody, type Write } from "@/components/routines/routine-body"
import { RoutineRuns, startRun } from "@/components/routines/routine-runs"
import type { RoutineSaver } from "@/components/routines/use-routine-save"
import type { Routines } from "@/hooks/use-routines"
import {
  carriedOver,
  same,
  withChange,
  type Change,
  type Place,
} from "@/lib/routines/edit"
import { comingRuns, pastRuns } from "@/lib/routines/runs"

/** How many coming runs the line shows. */
const COMING_SHOWN = 3

const ENDED: Readonly<
  Record<NonNullable<CoreApiRoutines["routines"][number]["ended"]>, string>
> = {
  date: "It has ended, because its last day is past.",
  runs: "It has ended, because it ran as often as you said.",
  mail: "It has ended, because the mail it waited for arrived.",
}

/** What else can be done with a routine, behind one button. Deleting it asks once more. */
function More({
  name,
  on,
  saver,
  onRename,
  onPause,
  onDelete,
}: {
  name: string
  on: boolean
  saver: RoutineSaver
  onRename: () => void
  onPause: () => Promise<void>
  onDelete: () => Promise<void>
}) {
  const [open, setOpen] = React.useState<"no" | "menu" | "delete">("no")
  const toggle = React.useRef<HTMLButtonElement>(null)
  const ask = React.useRef<HTMLParagraphElement>(null)
  React.useEffect(() => {
    if (open === "delete") ask.current?.focus()
  }, [open])
  const close = () => {
    setOpen("no")
    toggle.current?.focus()
  }
  return (
    <>
      <Button
        ref={toggle}
        variant="ghost"
        size="icon"
        className="-mr-2 ml-auto size-11 text-muted-foreground"
        aria-label="Rename, pause or delete"
        aria-expanded={open !== "no"}
        onClick={() => setOpen(open === "no" ? "menu" : "no")}
      >
        <Ellipsis aria-hidden />
      </Button>
      {open === "menu" ? (
        <div
          role="group"
          aria-label={name}
          className="flex w-full flex-wrap justify-end gap-2"
        >
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => {
              setOpen("no")
              onRename()
            }}
          >
            Rename
          </Button>
          {on ? (
            <ConfirmButton
              strength="tap"
              action="Pause"
              variant="outline"
              className="min-h-11"
              busy={saver.busy}
              onConfirm={async () => {
                await onPause()
                setOpen("no")
              }}
            />
          ) : null}
          <Button
            variant="outline"
            className="min-h-11 text-destructive"
            onClick={() => setOpen("delete")}
          >
            Delete
          </Button>
        </div>
      ) : open === "delete" ? (
        <div
          role="group"
          aria-label={`Delete ${name}`}
          className="flex w-full flex-wrap items-center justify-end gap-2 rounded-xl border p-3.5"
        >
          <p ref={ask} tabIndex={-1} className="mr-auto outline-none">
            Delete this routine? What it has waiting is let go.
          </p>
          <Button variant="outline" className="min-h-11" onClick={close}>
            Keep it
          </Button>
          <ConfirmButton
            strength="tap"
            action="Delete"
            variant="destructive"
            className="min-h-11"
            busy={saver.busy}
            onConfirm={onDelete}
          />
        </div>
      ) : null}
    </>
  )
}

/** A changed routine that is not saved yet, and the one it was made from. */
export type Draft = Write & Change

/** One routine in force: its runs, its sentence, and what the owner is changing in it. */
export function RoutineOne({
  held,
  draft,
  routines,
  saver,
  now,
  back,
  children,
  onDraft,
  onDeleted,
}: {
  held: GateRoutineInForce
  /** What the owner has changed and not saved, over the routine as it is now. */
  draft: Draft | undefined
  routines: Routines
  saver: RoutineSaver
  now: Date
  back: React.ReactNode
  children?: React.ReactNode
  onDraft: (draft: Draft | undefined) => void
  onDeleted: () => void
}) {
  const { routine: saved } = held
  const { view, runs, timezone, refresh } = routines
  const [place, setPlace] = React.useState<Place | null>(null)
  const [picked, setPicked] = React.useState<string>()
  const changed = draft !== undefined
  const write = draft ?? { from: saved, routine: saved, open: [] }
  const { from, routine } = write
  const core = runs?.routines.find(({ id }) => id === saved.id)

  const past = pastRuns(saved.id, core, view.proposals)
  const ended = changed ? undefined : core?.ended
  // Another start makes core count anew, and so does another end.
  const starts = same(routine.when, saved.when)
  const counted =
    starts && same(routine.ends, saved.ends) ? (core?.runs ?? 0) : 0
  const coming =
    ended === undefined
      ? comingRuns(routine, {
          timezone,
          now,
          count: COMING_SHOWN,
          runs: counted,
          next: starts ? core?.next : undefined,
          had: past,
        })
      : []
  const comes =
    ended !== undefined || coming.length > 0 || routine.when.type === "time"
      ? undefined
      : routine.when.type === "mail"
        ? "When it comes"
        : "When one is due"
  const keys = [
    ...past.map(({ slot }) => slot),
    ...coming.map((at) => at.toISOString()),
  ]
  const selected =
    picked !== undefined && keys.includes(picked)
      ? picked
      : startRun(past, coming)
  const day =
    coming.find((at) => at.toISOString() === selected) ?? coming[0] ?? now

  /** The routine in a newer list. It is said when that has it no more. */
  const standing = (newer: GateRoutinesView): GateRoutine | undefined => {
    const now = newer.routines.find((one) => one.routine.id === saved.id)
    if (now === undefined && newer.verified)
      saver.say({
        role: "alert",
        text: "Not saved, because this routine was deleted somewhere else.",
      })
    return now?.routine
  }
  /** Saves the routine with only this changed, and leaves what is being written. */
  const turn = (on: boolean) =>
    saver.save(
      (list) => withChange(list, { from: saved, routine: { ...saved, on } }),
      { said: on ? "It goes on." : "It is paused.", stale: standing }
    )

  return (
    <RoutineBody
      write={write}
      others={view.routines
        .map((one) => one.routine)
        .filter(({ id }) => id !== saved.id)}
      routines={routines}
      saver={saver}
      now={now}
      date={localParts(day, timezone).date}
      place={place}
      more={counted === 0 && past.some(({ state }) => state !== "skipped")}
      {...(changed ? { action: "Save" } : saved.on ? {} : { action: "Resume" })}
      aside={
        changed ? (
          <Button
            variant="outline"
            className="min-h-11"
            disabled={saver.busy}
            onClick={() => {
              setPlace(null)
              onDraft(undefined)
              saver.say({ role: "status", text: "Your changes are discarded." })
            }}
          >
            Discard
          </Button>
        ) : undefined
      }
      onWrite={(next) => onDraft({ ...next, from })}
      onPlace={setPlace}
      onSave={(next) =>
        changed
          ? saver.save((list) => withChange(list, { from, routine: next }), {
              said: "Saved.",
              done: () => {
                setPlace(null)
                onDraft(undefined)
              },
              // They were told of what changed on both sides, so theirs goes over it the next time.
              stale: (newer) => {
                const now = standing(newer)
                if (now === undefined) return
                const change = carriedOver({ from, routine: next }, now)
                onDraft({ ...write, ...change, from: now })
              },
            })
          : turn(true)
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        {back}
        <More
          name={saved.name}
          on={saved.on}
          saver={saver}
          onRename={() => setPlace({ blank: "name" })}
          onPause={() => turn(false)}
          onDelete={() =>
            saver.save(
              // Another look first at one that changed elsewhere since the owner saw it.
              (list) =>
                list.every((now) => now.id !== saved.id || same(now, saved))
                  ? list.filter(({ id }) => id !== saved.id)
                  : undefined,
              {
                said: `${saved.name} is deleted.`,
                done: onDeleted,
                stale: standing,
              }
            )
          }
        />
      </div>
      {children}
      {runs === null ? (
        <ReadProblem text="When it ran could not be read." onRetry={refresh} />
      ) : null}
      <RoutineRuns
        routine={routine}
        past={past}
        coming={coming}
        comes={comes}
        timezone={timezone}
        now={now}
        selected={selected}
        onSelect={setPicked}
      />
      {ended === undefined ? null : (
        <p className="text-sm text-muted-foreground">{ENDED[ended]}</p>
      )}
    </RoutineBody>
  )
}
