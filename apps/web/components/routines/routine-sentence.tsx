"use client"

import * as React from "react"

import {
  routineSentence,
  type GateRoutine,
  type RoutineBlank,
} from "@eido/schemas"
import { cn } from "@eido/ui/lib/utils"
import { Exact } from "@/components/exact"
import { samePlace, type Place } from "@/lib/routines/edit"
import type { Gap } from "@/lib/routines/gaps"
import { listened, moreTimes, shownRoutine } from "@/lib/routines/shown"

export const PLACE_NAMES: Readonly<Record<RoutineBlank | "name", string>> = {
  name: "Name",
  when: "When it runs",
  do: "What it does",
  alert: "How it tells you",
  ends: "When it ends",
}

/** The name of a blank in the DOM, for putting the focus back on it. */
export const placeKey = ({ blank, step }: Place): string =>
  step === undefined ? blank : `${blank} ${String(step)}`

/** The punctuation a text between two blanks begins with. */
const STOP = /^[,.]/

/** One blank: a button that opens what it can be. Dashed while it still has to be filled in. */
function Blank({
  place,
  text,
  after = "",
  gap,
  open,
  panelId,
  onOpen,
}: {
  place: Place
  text: string
  /** The comma or full stop after it, which must not start a line of its own. */
  after?: string
  gap: boolean
  open: boolean
  /** What it shows its choices in while it is open. */
  panelId: string
  onOpen: (place: Place) => void
}) {
  return (
    <button
      type="button"
      data-place={placeKey(place)}
      aria-label={`${PLACE_NAMES[place.blank]}: ${text}${gap ? ", to fill in" : ""}`}
      aria-expanded={open}
      aria-controls={open ? panelId : undefined}
      className="inline max-w-full rounded-md px-0.5 py-1 text-left leading-normal break-words outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 aria-expanded:bg-muted pointer-coarse:py-2.5"
      onClick={() => onOpen(place)}
    >
      <span
        className={cn(
          "font-medium underline decoration-2 underline-offset-4",
          gap
            ? "text-wait decoration-wait decoration-dashed"
            : "decoration-muted-foreground"
        )}
      >
        <Exact>{text}</Exact>
      </span>
      {after}
    </button>
  )
}

const either = new Intl.ListFormat("en-US", { type: "disjunction" })

/** The sentence has only the names of the people whose mail counts. This says who they are. */
function Listened({ routine }: { routine: GateRoutine }) {
  return listened(routine).map(({ name, counts }, at) => (
    <p
      key={at}
      data-listened
      className="text-sm [overflow-wrap:anywhere] text-muted-foreground"
    >
      <Exact>{name}</Exact> is{" "}
      {either
        .formatToParts(counts)
        .map(({ type, value }, part) =>
          type === "element" ? (
            <Exact key={part}>{value}</Exact>
          ) : (
            <React.Fragment key={part}>{value}</React.Fragment>
          )
        )}
      .
    </p>
  ))
}

/** A routine as one sentence, with its name over it where nothing else says it. */
export function RoutineSentence({
  routine,
  named,
  more,
  gaps,
  open,
  panelId,
  onOpen,
}: {
  routine: GateRoutine
  /** Whether the name stands here, to be changed like the rest. */
  named: boolean
  /** Whether it ran before its end began to count, and not since. */
  more: boolean
  gaps: readonly Gap[]
  open: Place | null
  panelId: string
  onOpen: (place: Place) => void
}) {
  const blank = (place: Place, text: string, after?: string) => (
    <Blank
      place={place}
      text={text}
      {...(after === undefined ? {} : { after })}
      gap={gaps.some((one) => samePlace(one.place, place))}
      open={samePlace(open, place)}
      panelId={panelId}
      onOpen={onOpen}
    />
  )
  const { ends } = routine
  const parts = routineSentence(shownRoutine(routine)).map((part) =>
    more && ends?.type === "runs" && "blank" in part && part.blank === "ends"
      ? { ...part, text: moreTimes(ends.runs) }
      : part
  )
  return (
    <div className="flex flex-col gap-1">
      {named ? (
        <p>
          {blank(
            { blank: "name" },
            routine.name.trim() === "" ? "No name yet" : routine.name
          )}
        </p>
      ) : null}
      <p className="text-lg leading-loose text-pretty" data-sentence>
        {parts.map((part, at) => {
          if (!("blank" in part))
            return (
              <React.Fragment key={at}>
                {part.text.replace(STOP, "")}
              </React.Fragment>
            )
          const next = parts[at + 1]
          return (
            <React.Fragment key={at}>
              {blank(
                {
                  blank: part.blank,
                  ...(part.step === undefined ? {} : { step: part.step }),
                },
                part.text,
                next === undefined ? undefined : STOP.exec(next.text)?.[0]
              )}
            </React.Fragment>
          )
        })}
      </p>
      <Listened routine={routine} />
    </div>
  )
}
