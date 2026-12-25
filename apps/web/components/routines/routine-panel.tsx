"use client"

import * as React from "react"

import { stepInWords, type GateRoutine } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Exact } from "@/components/exact"
import { ProblemLine } from "@/components/trace-lines"
import { EndsPicker } from "@/components/routines/picker-ends"
import { Pills, TextField } from "@/components/routines/picker-parts"
import { StepPicker } from "@/components/routines/picker-step"
import { WhenPicker } from "@/components/routines/picker-when"
import { PLACE_NAMES } from "@/components/routines/routine-sentence"
import {
  emptyStep,
  MAX_STEPS,
  swapSteps,
  withEnds,
  withStep,
  type Place,
} from "@/lib/routines/edit"
import type { MailAccount } from "@/lib/routines/api"
import type { Gap } from "@/lib/routines/gaps"
import { capital, shownRoutine } from "@/lib/routines/shown"

const QUIET = "min-h-11 px-3 text-muted-foreground"

/** The steps around the open one: where it stands, taking it out, and one more after the last. */
function StepActions({
  routine,
  at,
  onChange,
  onPlace,
}: {
  routine: GateRoutine
  at: number
  onChange: (routine: GateRoutine) => void
  onPlace: (place: Place | null) => void
}) {
  const { steps } = routine
  const many = steps.length > 1
  /** `first` is the earlier of the two steps that change places. */
  const swap = (first: number, to: number) => {
    onChange(swapSteps(routine, first))
    onPlace({ blank: "do", step: to })
  }
  return (
    <div className="-mx-3 flex flex-wrap">
      {at > 0 ? (
        <Button
          variant="ghost"
          className={QUIET}
          onClick={() => swap(at - 1, at - 1)}
        >
          Do it earlier
        </Button>
      ) : null}
      {at < steps.length - 1 ? (
        <Button
          variant="ghost"
          className={QUIET}
          onClick={() => swap(at, at + 1)}
        >
          Do it later
        </Button>
      ) : null}
      {many ? (
        <Button
          variant="ghost"
          className={QUIET}
          onClick={() => {
            onChange({ ...routine, steps: steps.filter((_, n) => n !== at) })
            onPlace(null)
          }}
        >
          Remove this step
        </Button>
      ) : null}
      {steps.length < MAX_STEPS ? (
        <Button
          variant="ghost"
          className={QUIET}
          onClick={() => {
            onChange({ ...routine, steps: [...steps, emptyStep("todo")] })
            onPlace({ blank: "do", step: steps.length })
          }}
        >
          Add a step
        </Button>
      ) : null}
    </div>
  )
}

/** What the open blank can be. It takes the focus when it opens, and gives it back when done. */
export function RoutinePanel({
  id,
  routine,
  place,
  gap,
  accounts,
  today,
  onChange,
  onPlace,
  onDone,
}: {
  id: string
  routine: GateRoutine
  place: Place
  /** What is wrong with it, when something is. */
  gap: Gap | undefined
  accounts: readonly MailAccount[] | null | undefined
  today: string
  onChange: (routine: GateRoutine) => void
  onPlace: (place: Place | null) => void
  onDone: () => void
}) {
  const panel = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => panel.current?.focus(), [])
  const { blank, step: at = 0 } = place
  const step = routine.steps[at]
  const shown = shownRoutine(routine).steps[at]
  return (
    <div
      ref={panel}
      id={id}
      role="group"
      tabIndex={-1}
      aria-label={
        blank === "do" && shown !== undefined
          ? capital(stepInWords(shown))
          : PLACE_NAMES[blank]
      }
      className="flex flex-col gap-4 rounded-xl border bg-muted/40 p-3.5 outline-none focus-visible:border-ring"
    >
      {blank === "name" ? (
        <TextField
          label="Name"
          value={routine.name}
          maxLength={80}
          onChange={(name) => onChange({ ...routine, name })}
        />
      ) : blank === "when" ? (
        <WhenPicker
          when={routine.when}
          today={today}
          onChange={(when) => onChange({ ...routine, when })}
        />
      ) : blank === "alert" ? (
        <Pills
          label="When it has something to show"
          tip={{
            label: "What always alerts you",
            text: "What waits for you, and a step that did not run, alert you either way.",
          }}
          value={routine.alert ? "alert" : "quiet"}
          options={[
            { value: "alert", label: "Alert me" },
            { value: "quiet", label: "Show it quietly" },
          ]}
          onChange={(value) =>
            onChange({ ...routine, alert: value === "alert" })
          }
        />
      ) : blank === "ends" ? (
        <EndsPicker
          ends={routine.ends}
          today={today}
          onChange={(ends) => onChange(withEnds(routine, ends))}
        />
      ) : step === undefined ? null : (
        <>
          <StepPicker
            step={step}
            accounts={accounts}
            hasDue={routine.when.type === "bill"}
            onChange={(next) => onChange(withStep(routine, at, next))}
          />
          <StepActions
            routine={routine}
            at={at}
            onChange={onChange}
            onPlace={onPlace}
          />
        </>
      )}
      {gap === undefined || gap.missing === true ? null : (
        <ProblemLine>
          <Exact>{gap.text}</Exact>.
        </ProblemLine>
      )}
      <Button
        variant="outline"
        className="min-h-11 self-start"
        onClick={onDone}
      >
        Done
      </Button>
    </div>
  )
}
