"use client"

import * as React from "react"

import { addDays, localParts, type GateRoutine } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { SaveNotice } from "@/components/access/access-bar"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { Exact } from "@/components/exact"
import { InfoTip } from "@/components/info-tip"
import { RoutinePanel } from "@/components/routines/routine-panel"
import { RoutinePaper } from "@/components/routines/routine-paper"
import {
  placeKey,
  RoutineSentence,
} from "@/components/routines/routine-sentence"
import { TrialResult, useTrial } from "@/components/routines/routine-try"
import type { RoutineSaver } from "@/components/routines/use-routine-save"
import { MarkColumn } from "@/components/things/marks"
import type { Routines } from "@/hooks/use-routines"
import {
  samePlace,
  withAccount,
  type OpenBlank,
  type Place,
} from "@/lib/routines/edit"
import { gapsOf, type Gap } from "@/lib/routines/gaps"

/** What decides each kind of step, and why a tap is enough to save it. */
function Notes({ routine }: { routine: GateRoutine }) {
  const does = new Set(routine.steps.map((step) => step.do))
  const waits = does.has("email") || does.has("write")
  return (
    <ul className="flex flex-col gap-1.5">
      {routine.when.type === "bill" && routine.ends?.type === "runs" ? (
        <li className="flex items-center gap-3">
          <MarkColumn mark="so" />
          <span className="min-w-0">
            Only bills from senders you have written to, or in your files.
          </span>
          <InfoTip label="Which bills count">
            It runs a set number of times, and nobody else should use those up.
            To include every bill, end it on a date or stop it yourself.
          </InfoTip>
        </li>
      ) : null}
      {does.has("email") ? (
        <li className="flex items-center gap-3">
          <MarkColumn mark="waits" />
          <span className="min-w-0">Each email waits for your passkey.</span>
          <InfoTip label="Why a tap saves this routine">
            A tap saves this routine, because it sends nothing by itself. Each
            email shows here first and waits for your passkey.
          </InfoTip>
        </li>
      ) : null}
      {does.has("write") ? (
        <li className="flex items-center gap-3">
          <MarkColumn mark="waits" />
          <span className="min-w-0">What the model writes waits for you.</span>
        </li>
      ) : null}
      {does.has("todo") ? (
        <li className="flex items-center gap-3">
          <MarkColumn mark="so" />
          <span className="min-w-0">
            Your rules decide each{" "}
            <span className="whitespace-nowrap">to-do</span>.
          </span>
          <InfoTip label="What a routine may do">
            A tap saves this routine, because it has no access of its own.
            Change your rules and it follows them the next time.
          </InfoTip>
        </li>
      ) : null}
      {waits || does.has("todo") ? null : (
        <li className="flex items-center gap-3">
          <MarkColumn mark="so" />
          <span className="min-w-0">It only reads, and changes nothing.</span>
        </li>
      )}
    </ul>
  )
}

/** What is left to fill in or put right. Each opens its place. */
function Gaps({
  id,
  gaps,
  onOpen,
}: {
  id: string
  gaps: readonly Gap[]
  onOpen: (place: Place) => void
}) {
  if (gaps.length === 0) return null
  return (
    <div id={id} className="flex flex-col text-sm">
      <p className="text-muted-foreground">Still to do:</p>
      <ul className="flex flex-col">
        {gaps.map(({ place, text }) => (
          <li key={placeKey(place)}>
            <Button
              variant="link"
              className="h-auto min-h-11 max-w-full px-0 text-left whitespace-normal text-wait"
              onClick={() => onOpen(place)}
            >
              <Exact>{text}</Exact>
            </Button>
          </li>
        ))}
      </ul>
    </div>
  )
}

export type Write = {
  routine: GateRoutine
  /** Blanks the owner still has to look at, though they hold something. */
  open: readonly OpenBlank[]
}

/**
 * The part every card of a routine shares: its sentence, what each blank can be, its emails, one
 * try, and the button that saves it.
 */
export function RoutineBody({
  write,
  others,
  routines,
  saver,
  now,
  date,
  place,
  named = false,
  more = false,
  action,
  aside,
  children,
  onWrite,
  onPlace,
  onSave,
}: {
  write: Write
  /** The rest of the list, which it has to fit in with. */
  others: readonly GateRoutine[]
  routines: Routines
  saver: RoutineSaver
  now: Date
  /** The day its emails are shown for. */
  date: string
  /** What is open to be changed. */
  place: Place | null
  /** Whether its name stands over the sentence. */
  named?: boolean
  /** Whether it ran before its end began to count, and not since. */
  more?: boolean
  /** What saving it is called. Absent when there is nothing to save. */
  action?: string
  /** The other buttons beside it. */
  aside?: React.ReactNode
  /** What stands above the sentence. */
  children?: React.ReactNode
  onWrite: (write: Write) => void
  onPlace: (place: Place | null) => void
  onSave: (routine: GateRoutine) => Promise<void>
}) {
  const id = React.useId()
  const root = React.useRef<HTMLDivElement>(null)
  const { accounts, timezone } = routines
  const routine = withAccount(write.routine, accounts ?? undefined)
  const gaps = gapsOf(routine, others, write.open)
  const { trial, start, clear } = useTrial()
  const today = localParts(now, timezone).date

  /** The owner looked at this blank and left it, or changed it. */
  const settled = (blank: Place["blank"]) =>
    write.open.filter((one) => one !== blank)
  const change = (next: GateRoutine) => {
    clear()
    saver.say(null)
    onWrite({
      routine: next,
      open: place === null ? write.open : settled(place.blank),
    })
  }
  const close = (from: Place) => {
    onWrite({ ...write, open: settled(from.blank) })
    onPlace(null)
    // A name that stands in the card's title has no blank to go back to.
    ;(
      root.current?.querySelector<HTMLElement>(
        `[data-place="${placeKey(from)}"]`
      ) ?? root.current
    )?.focus()
  }
  const facts = {
    date,
    ...(routine.when.type === "bill"
      ? { due: addDays(date, routine.when.daysBefore) }
      : {}),
  }
  const ready = gaps.length === 0
  const described = ready ? undefined : `${id}-gaps`

  return (
    <div
      ref={root}
      tabIndex={-1}
      className="flex min-w-0 flex-col gap-4 outline-none"
    >
      {children}
      <RoutineSentence
        routine={routine}
        named={named}
        more={more}
        gaps={gaps}
        open={place}
        panelId={`${id}-panel`}
        onOpen={(to) => (samePlace(place, to) ? close(to) : onPlace(to))}
      />
      {place === null ? null : (
        <RoutinePanel
          key={placeKey(place)}
          id={`${id}-panel`}
          routine={routine}
          place={place}
          gap={gaps.find((gap) => samePlace(place, gap.place))}
          accounts={accounts}
          today={today}
          onChange={change}
          onPlace={(to) => {
            onPlace(to)
            if (to === null) root.current?.focus()
          }}
          onDone={() => close(place)}
        />
      )}
      <Notes routine={routine} />
      {routine.steps.map((step, at) =>
        step.do === "brief" ||
        // A try shows it as the gate would hold it.
        (trial?.status === "done" && trial.steps[at]?.intent !== undefined) ||
        samePlace(place, { blank: "do", step: at }) ? null : (
          <RoutinePaper key={at} step={step} facts={facts} />
        )
      )}
      {trial === null ? null : <TrialResult trial={trial} />}
      <Gaps id={`${id}-gaps`} gaps={gaps} onOpen={onPlace} />
      <SaveNotice notice={saver.notice} />
      <div className="flex flex-wrap items-center gap-2 border-t pt-3">
        <Button
          variant="outline"
          className="min-h-11"
          disabled={!ready || trial?.status === "running"}
          aria-describedby={described}
          onClick={() => {
            onPlace(null)
            void start(routine)
          }}
        >
          Try it once
        </Button>
        <div className="ml-auto flex flex-wrap justify-end gap-2">
          {aside}
          {action === undefined ? null : (
            <ConfirmButton
              strength="tap"
              action={action}
              busy={saver.busy}
              disabled={!ready}
              aria-describedby={described}
              className="min-h-11"
              onConfirm={() => onSave(routine)}
            />
          )}
        </div>
      </div>
    </div>
  )
}
