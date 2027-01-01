"use client"

import * as React from "react"

import {
  localParts,
  type GateRoutine,
  type GateRoutineStep,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { Exact } from "@/components/exact"
import { Answer, MarkedLine, NotRun } from "@/components/routines/step-result"
import { useOpenThing } from "@/components/things/context"
import { Dot, type Mark } from "@/components/things/marks"
import { momentInWords, shortDate } from "@/lib/routines/dates"
import { runDate, type PastRun, type StepOutcome } from "@/lib/routines/runs"
import { capital, STEP_NAMES } from "@/lib/routines/shown"

/** How many past runs the line starts with. */
const PAST_SHOWN = 3
/** How many of either side a narrow card has room for. */
const NARROW = 2

type Cell = {
  key: string
  date: string
  label: string
  mark: Mark
  /** It has no room in a narrow card. */
  far: boolean
}

const HALF = "absolute top-[1.4375rem] border-t-2"

/** The piece of the line behind one run: whole, dashed while it is to come, broken where it broke. */
function Line({ mark }: { mark: Mark }) {
  if (mark === "stopped")
    return (
      <>
        <span
          aria-hidden
          className={`${HALF} right-[70%] left-0 border-flow`}
        />
        <span
          aria-hidden
          className={`${HALF} right-0 left-[70%] border-flow`}
        />
      </>
    )
  return (
    <span
      aria-hidden
      className={cn(
        HALF,
        "inset-x-0",
        mark === "next" ? "border-dashed border-border" : "border-flow"
      )}
    />
  )
}

function Cells({
  cells,
  wraps,
  selected,
  onSelect,
}: {
  cells: readonly Cell[]
  wraps: boolean
  selected: string
  onSelect: (key: string) => void
}) {
  return (
    <div
      role="group"
      aria-label="Runs"
      className={cn(
        wraps ? "grid grid-cols-[repeat(auto-fill,minmax(4.5rem,1fr))]" : "flex"
      )}
    >
      {cells.map(({ key, date, label, mark, far }) => (
        <button
          key={key}
          type="button"
          data-run={key}
          aria-pressed={key === selected}
          className={cn(
            "group/run relative flex min-h-20 min-w-0 flex-1 flex-col items-center gap-2 rounded-lg px-0.5 pt-4 pb-1 text-center text-xs leading-tight text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 aria-pressed:text-foreground @sm:text-sm",
            far && !wraps && "hidden @sm:flex"
          )}
          onClick={() => onSelect(key)}
        >
          <Line mark={mark} />
          <span className="relative flex h-3.5 items-center">
            <Dot mark={mark} />
          </span>
          <span className="max-w-full break-words">
            <span className="border-b-2 border-transparent group-aria-pressed/run:border-foreground">
              {date}
            </span>
            {label === "" ? null : (
              <>
                <span className="sr-only">, </span>
                <span className="mt-1 block">{label}</span>
              </>
            )}
          </span>
        </button>
      ))}
    </div>
  )
}

/** What one step of a run was when it ran, and what became of the change it proposed. */
function RunStep({
  outcome,
  step,
}: {
  outcome: StepOutcome
  /** The step as the routine has it now, when it is still of the same kind: where to put it right. */
  step: GateRoutineStep | undefined
}) {
  const open = useOpenThing()
  const { proposal, answer, documentIds, why, words } = outcome
  const waits = proposal?.state === "pending"
  return (
    <MarkedLine
      mark={outcome.mark}
      title={<Exact>{capital(words ?? STEP_NAMES[outcome.do])}</Exact>}
    >
      {outcome.outcome === "not_run" ? null : (
        <p className="text-sm text-muted-foreground">{outcome.label}</p>
      )}
      {outcome.outcome === "not_run" ? (
        <NotRun step={step} {...(why === undefined ? {} : { why })} />
      ) : null}
      {answer === undefined ? null : (
        <Answer
          text={answer}
          {...(documentIds === undefined ? {} : { documentIds })}
        />
      )}
      {proposal === undefined ? null : (
        <Button
          variant={waits ? "default" : "outline"}
          className="mt-1 min-h-11"
          onClick={() =>
            open(waits ? "waiting" : "done", { intent: proposal.intentId })
          }
        >
          {waits ? "Look at it" : "See it in full"}
        </Button>
      )}
    </MarkedLine>
  )
}

const LEFT_OUT: Readonly<Record<NonNullable<PastRun["leftOut"]>, string>> = {
  asleep:
    "Your Mac was asleep at its time, and this routine leaves such a run out.",
  ended: "The routine had ended by then.",
  newer: "A newer run came before this one could start.",
  overdue:
    "The bill was past due before its turn came: more came than this routine may run for, or your Mac was asleep.",
}

function PastDetail({
  run,
  routine,
  timezone,
}: {
  run: PastRun
  routine: GateRoutine
  timezone: string
}) {
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        {`${momentInWords(new Date(run.at), timezone)}.`}
        {run.leftOut === undefined ? "" : ` ${LEFT_OUT[run.leftOut]}`}
        {run.late ? " It ran late, because your Mac was asleep." : ""}
      </p>
      {run.steps.length === 0 ? null : (
        <ul className="flex flex-col gap-4">
          {run.steps.map((outcome, at) => {
            const step = routine.steps[at]
            return (
              <li key={at}>
                <RunStep
                  outcome={outcome}
                  step={step?.do === outcome.do ? step : undefined}
                />
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

/** The key of a next run that nothing gives a date. */
const UNDATED = "next"

/** The run a card starts with: the last one when something is wrong or waits, else the next. */
export function startRun(
  past: readonly PastRun[],
  coming: readonly Date[]
): string {
  const last = past.at(-1)
  return last?.mark === "stopped" || last?.mark === "waits"
    ? last.slot
    : (coming[0]?.toISOString() ?? UNDATED)
}

/** The past and the coming runs on one line. Pressing one shows what it did. */
export function RoutineRuns({
  routine,
  past,
  coming,
  comes,
  timezone,
  now,
  selected,
  onSelect,
}: {
  /** The routine in force. */
  routine: GateRoutine
  past: readonly PastRun[]
  coming: readonly Date[]
  /** What the next run waits for, when nothing gives it a date. */
  comes: string | undefined
  timezone: string
  now: Date
  selected: string
  onSelect: (key: string) => void
}) {
  const [all, setAll] = React.useState(false)
  const root = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    // The button that asked for them is gone, so the focus goes to the first of them.
    if (all) root.current?.querySelector<HTMLElement>("[data-run]")?.focus()
  }, [all])
  const today = localParts(now, timezone).date
  const shown = all ? past : past.slice(-PAST_SHOWN)
  const cells: Cell[] = [
    ...shown.map((run, at) => ({
      key: run.slot,
      date: shortDate(runDate(run, timezone), today),
      label: run.label,
      mark: run.mark,
      far: at < shown.length - NARROW,
    })),
    ...coming.map((at, place) => ({
      key: at.toISOString(),
      date: shortDate(localParts(at, timezone).date, today),
      label: !routine.on ? "Paused" : place === 0 ? "Next" : "",
      mark: "next" as const,
      far: place >= NARROW,
    })),
    ...(comes === undefined
      ? []
      : [
          {
            key: UNDATED,
            date: "Next",
            label: routine.on ? comes : "Paused",
            mark: "next" as const,
            far: false,
          },
        ]),
  ]
  const run = past.find(({ slot }) => slot === selected)
  return (
    <div ref={root} className="flex flex-col gap-2">
      {cells.length === 0 ? null : (
        <Cells
          cells={cells}
          wraps={all}
          selected={selected}
          onSelect={onSelect}
        />
      )}
      {past.length > NARROW && !all ? (
        <Button
          variant="ghost"
          className={cn(
            "-mx-3 min-h-11 self-start text-muted-foreground",
            past.length <= PAST_SHOWN && "@sm:hidden"
          )}
          onClick={() => setAll(true)}
        >
          {`All ${String(past.length)} past runs`}
        </Button>
      ) : null}
      {run === undefined ? null : (
        <PastDetail run={run} routine={routine} timezone={timezone} />
      )}
    </div>
  )
}
