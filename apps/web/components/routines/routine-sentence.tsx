"use client"

import * as React from "react"

import {
  routineSentence,
  type GateRoutine,
  type RoutineBlank,
} from "@eido/schemas"
import { cn } from "@eido/ui/lib/utils"
import { samePlace, type Place } from "@/lib/routines/edit"
import type { Gap } from "@/lib/routines/gaps"
import { shownRoutine } from "@/lib/routines/shown"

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

/** One blank: a button that opens what it can be. Dashed while it still has to be filled in. */
export function Blank({
  place,
  text,
  gap,
  open,
  panelId,
  onOpen,
}: {
  place: Place
  text: string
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
      className={cn(
        "inline max-w-full rounded-md px-0.5 py-1 text-left leading-normal font-medium break-words underline decoration-2 underline-offset-4 outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 aria-expanded:bg-muted pointer-coarse:py-2.5",
        gap
          ? "text-wait decoration-wait decoration-dashed"
          : "decoration-muted-foreground"
      )}
      onClick={() => onOpen(place)}
    >
      {text}
    </button>
  )
}

/** A routine as one sentence, with its name over it where nothing else says it. */
export function RoutineSentence({
  routine,
  named,
  gaps,
  open,
  panelId,
  onOpen,
}: {
  routine: GateRoutine
  /** Whether the name stands here, to be changed like the rest. */
  named: boolean
  gaps: readonly Gap[]
  open: Place | null
  panelId: string
  onOpen: (place: Place) => void
}) {
  const blank = (place: Place, text: string) => (
    <Blank
      place={place}
      text={text}
      gap={gaps.some((one) => samePlace(one.place, place))}
      open={samePlace(open, place)}
      panelId={panelId}
      onOpen={onOpen}
    />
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
        {routineSentence(shownRoutine(routine)).map((part, at) => (
          <React.Fragment key={at}>
            {"blank" in part
              ? blank(
                  {
                    blank: part.blank,
                    ...(part.step === undefined ? {} : { step: part.step }),
                  },
                  part.text
                )
              : part.text}
          </React.Fragment>
        ))}
      </p>
    </div>
  )
}
