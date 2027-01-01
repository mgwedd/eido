"use client"

import * as React from "react"

import { localParts, type GateRoutine } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Field, FieldLabel } from "@eido/ui/components/field"
import { Textarea } from "@eido/ui/components/textarea"
import { SaveNotice, type BarNotice } from "@/components/access/access-bar"
import { RoutineBody, type Write } from "@/components/routines/routine-body"
import type { RoutineSaver } from "@/components/routines/use-routine-save"
import { useUnsavedWork } from "@/components/things/context"
import { RunningLine } from "@/components/trace-lines"
import type { Routines } from "@/hooks/use-routines"
import { draftRoutine } from "@/lib/routines/api"
import {
  routineId,
  startOf,
  withRoutine,
  type Place,
} from "@/lib/routines/edit"
import { comingRuns } from "@/lib/routines/runs"

/** The day of the first run of a routine that is not saved yet, or today for one an event starts. */
function firstDate(routine: GateRoutine, timezone: string, now: Date): string {
  const [first = now] = comingRuns(routine, { timezone, now, count: 1 })
  return localParts(first, timezone).date
}

/** A routine that is not in the list yet: checked, filled in, tried and turned on. */
export function UnsavedRoutine({
  write,
  routines,
  saver,
  now,
  finish = (routine) => ({
    ...routine,
    id: routineId(routine.name, routine.id),
  }),
  aside,
  children,
  onWrite,
  onSaved,
}: {
  write: Write
  routines: Routines
  saver: RoutineSaver
  now: Date
  /** What goes into the list: a new one gets an id made of its name. */
  finish?: (routine: GateRoutine) => GateRoutine
  aside?: React.ReactNode
  children?: React.ReactNode
  onWrite: (write: Write) => void
  onSaved: (routine: GateRoutine) => void
}) {
  const [place, setPlace] = React.useState<Place | null>(null)
  const others = routines.view.routines.map(({ routine }) => routine)
  return (
    <RoutineBody
      write={write}
      others={others}
      routines={routines}
      saver={saver}
      now={now}
      date={firstDate(write.routine, routines.timezone, now)}
      place={place}
      named
      action="Turn on"
      aside={aside}
      onWrite={onWrite}
      onPlace={setPlace}
      onSave={(routine) => {
        const made = { ...finish(routine), on: true }
        const has = (list: readonly GateRoutine[]) =>
          list.some(({ id }) => id === made.id)
        return saver.save(
          // One that was turned on elsewhere meanwhile is looked at first.
          (list) =>
            has(list) && !has(others) ? undefined : withRoutine(list, made),
          { said: `${made.name} is on.`, done: () => onSaved(made) }
        )
      }}
    >
      {children}
    </RoutineBody>
  )
}

type Asked =
  | { status: "idle" }
  | { status: "writing" }
  /** The model gave nothing to start from; the blanks can still be filled in by hand. */
  | { status: "failed"; notice: BarNotice }

const NOT_WRITTEN: Readonly<
  Record<"ready" | "busy" | "expired" | "error", BarNotice>
> = {
  ready: {
    role: "alert",
    text: "That does not say what to do and when to do it again. Say it another way, or fill in the blanks yourself.",
  },
  busy: {
    role: "alert",
    text: "The model on your Mac is not ready. Try again, or fill in the blanks yourself.",
  },
  expired: { role: "alert", text: "Your session ended.", signIn: true },
  error: {
    role: "alert",
    text: "Your Mac did not answer. Try again, or fill in the blanks yourself.",
  },
}

/** The owner's own sentence, which the model on the Mac turns into a routine to check. */
export function RoutineSentenceForm({
  onStart,
}: {
  onStart: (write: Write) => void
}) {
  const id = React.useId()
  const [text, setText] = React.useState("")
  const [asked, setAsked] = React.useState<Asked>({ status: "idle" })
  const running = React.useRef<AbortController>(null)
  React.useEffect(() => () => running.current?.abort(), [])
  const writing = asked.status === "writing"
  useUnsavedWork(text.trim() !== "")

  const submit = async () => {
    const controller = new AbortController()
    running.current = controller
    setAsked({ status: "writing" })
    const answer = await draftRoutine(text, controller.signal)
    if (controller.signal.aborted) return
    if (answer.status === "ready" && answer.value.routine !== undefined)
      return onStart(startOf(answer.value))
    setAsked({ status: "failed", notice: NOT_WRITTEN[answer.status] })
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (text.trim() !== "" && !writing) void submit()
      }}
    >
      <Field>
        <FieldLabel htmlFor={id}>What should eido do, and when?</FieldLabel>
        <Textarea
          id={id}
          value={text}
          maxLength={2_000}
          disabled={writing}
          placeholder="On the 1st of every month, email Rowan that the rent goes out on the 5th"
          className="min-h-24"
          onChange={(event) => setText(event.target.value)}
        />
      </Field>
      {writing ? <RunningLine label="Writing it…" /> : null}
      <SaveNotice notice={asked.status === "failed" ? asked.notice : null} />
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          className="min-h-11"
          disabled={writing || text.trim() === ""}
        >
          Write it
        </Button>
        <Button
          variant="outline"
          className="min-h-11"
          onClick={() => onStart(startOf({}))}
        >
          Fill in the blanks myself
        </Button>
      </div>
    </form>
  )
}
