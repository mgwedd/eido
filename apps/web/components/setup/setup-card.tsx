"use client"

import { ChevronLeft, ChevronRight } from "lucide-react"
import Link from "next/link"
import * as React from "react"

import type { GateSetup } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { InfoTip } from "@/components/info-tip"
import { ActionButton } from "@/components/setup/action-button"
import {
  CardFailed,
  CardLoading,
  NotHeard,
} from "@/components/setup/card-state"
import { Fold } from "@/components/setup/fold"
import { Headline, StepLine } from "@/components/setup/marks"
import { useThingTitle, type ThingProps } from "@/components/things/context"
import { Dot, type Mark } from "@/components/things/marks"
import { gentle, useLive } from "@/hooks/use-live"
import {
  findStep,
  forPerson,
  goBack,
  goOn,
  loadSteps,
  recordStep,
  refusalLine,
  sortProblems,
  startAt,
  takeIn,
  type Position,
  type SetupFeature,
  type StepAt,
} from "@/lib/setup/setup"
import { count } from "@/lib/setup/words"
import { thingHref } from "@/lib/things"

const FEATURE_MARK: Record<SetupFeature["state"], Mark> = {
  on: "so",
  part: "waits",
  off: "past",
}

/** Nothing on the page moves by itself unless the Mac can prove the step. */
const waitsForMac = ({ step }: StepAt): boolean =>
  !step.ticks && step.state !== "done"

function StepView({
  at,
  busy,
  onDone,
  onLater,
  onNext,
  onBack,
  onAsked,
}: {
  at: StepAt
  busy: boolean
  onDone: () => void
  onLater: () => void
  onNext: () => void
  onBack: () => void
  onAsked: () => void
}) {
  const { feature, step } = at
  const title = React.useId()
  const place = feature.steps.findIndex(({ id }) => id === step.id) + 1
  const total = feature.steps.length
  const done = step.state === "done"
  const elsewhere =
    waitsForMac(at) && ["terminal", "mac", "link"].includes(step.action.kind)
  return (
    <section aria-labelledby={title} className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3 text-sm text-muted-foreground">
          <span className="flex min-w-0 items-center">
            <span className="truncate">{feature.title}</span>
            <InfoTip label={`About ${feature.title}`}>{feature.tip}</InfoTip>
          </span>
          {total > 1 ? (
            <span className="shrink-0 tabular-nums">
              {place} of {total}
            </span>
          ) : null}
        </div>
        {total > 1 ? (
          <StepLine
            label={`Step ${String(place)} of ${String(total)}`}
            marks={feature.steps.map(({ id, state }) =>
              state === "done" ? "so" : id === step.id ? "waits" : "past"
            )}
          />
        ) : null}
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-start gap-1">
          <h3 id={title} className="font-heading text-base font-medium">
            {step.title}
          </h3>
          {step.tip === undefined ? null : (
            <InfoTip label={`About this step: ${step.title}`}>
              {step.tip}
            </InfoTip>
          )}
        </div>
        {step.changed === undefined ? null : (
          <p className="text-sm">{step.changed}</p>
        )}
      </div>
      {step.opens === undefined ? null : (
        <ul
          aria-label="What this allows"
          className="flex flex-col gap-1.5 border-l-2 border-flow pl-3 text-sm"
        >
          {step.opens.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      <ActionButton
        key={at.key}
        action={step.action}
        primary={!done}
        onDone={onAsked}
      />
      {done ? (
        <p className="flex items-center gap-2 text-sm">
          <Dot mark="so" />
          Done
        </p>
      ) : elsewhere ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Dot mark="waits" />
          eido notices when this is done.
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
        <Button
          variant="ghost"
          onClick={onBack}
          className="-ml-3 h-11 px-3 text-muted-foreground"
        >
          <ChevronLeft aria-hidden />
          Back
        </Button>
        <div className="flex gap-2">
          {done ? (
            <Button variant="outline" onClick={onNext} className="h-11 px-4">
              Next
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={onLater}
                className="h-11 px-3 text-muted-foreground"
              >
                Later
              </Button>
              {step.ticks ? (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={onDone}
                  className="h-11 px-4"
                >
                  Done
                </Button>
              ) : null}
            </>
          )}
        </div>
      </div>
    </section>
  )
}

const doneCount = (feature: SetupFeature): number =>
  feature.steps.filter(({ state }) => state === "done").length

function FeatureRow({
  feature,
  onOpen,
}: {
  feature: SetupFeature
  onOpen: (id: string) => void
}) {
  const open = feature.steps.some((step) => step.state !== "done")
  const state =
    feature.state === "on"
      ? "On"
      : feature.state === "off"
        ? "Off"
        : `${String(doneCount(feature))} of ${String(feature.steps.length)}`
  return (
    <li className="flex min-h-12 items-center gap-2.5 py-0.5">
      <Dot mark={FEATURE_MARK[feature.state]} />
      <span className="flex min-w-0 flex-1 items-center">
        <span className="truncate text-sm">{feature.title}</span>
        <InfoTip label={`About ${feature.title}`}>{feature.tip}</InfoTip>
      </span>
      {open ? (
        <Button
          variant="ghost"
          onClick={() => onOpen(feature.id)}
          aria-label={`Set up ${feature.title}, ${state}`}
          className="-mr-2 h-11 px-2 font-normal text-muted-foreground tabular-nums"
        >
          {state}
          <ChevronRight aria-hidden />
        </Button>
      ) : (
        <span className="text-sm text-muted-foreground">{state}</span>
      )}
    </li>
  )
}

function FeatureList({
  features,
  label,
  onOpen,
}: {
  features: readonly SetupFeature[]
  label: string
  onOpen: (id: string) => void
}) {
  return (
    <ul
      aria-label={label}
      className="grid grid-cols-1 gap-x-10 @2xl:grid-cols-2"
    >
      {features.map((feature) => (
        <FeatureRow key={feature.id} feature={feature} onOpen={onOpen} />
      ))}
    </ul>
  )
}

function Overview({
  setup,
  size,
  onContinue,
  onOpen,
}: {
  setup: GateSetup
  size: ThingProps["size"]
  onContinue: () => void
  onOpen: (id: string) => void
}) {
  const left = forPerson(setup).length
  const wrong = sortProblems(setup).wrong.length
  const on = setup.features.filter(({ state }) => state === "on")
  const begun = setup.features.filter(
    ({ state, needed }) => state === "part" || (state === "off" && needed)
  )
  const could = setup.features.filter(
    ({ state, needed }) => state === "off" && !needed
  )
  // What is left to do comes first; what could be turned on waits until it is done.
  const folded = size === "card" && left > 0
  const offer = (
    <FeatureList features={could} label="Not in use" onOpen={onOpen} />
  )
  const works = <FeatureList features={on} label="On" onOpen={onOpen} />
  return (
    <div className="flex flex-col gap-4">
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-2">
        <Headline mark={left === 0 ? "so" : "waits"}>
          {left === 0 ? "All set" : `${count(left, "step")} left`}
        </Headline>
        {left === 0 ? null : (
          <Button onClick={onContinue} className="h-11 px-4">
            Continue
          </Button>
        )}
      </div>
      {wrong === 0 ? null : (
        <Link
          href={thingHref("health")}
          className="-my-2 flex min-h-11 items-center gap-2.5 text-sm"
        >
          <Dot mark="waits" />
          <span className="flex-1">
            {count(wrong, "thing needs", "things need")} a look
          </span>
          <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
        </Link>
      )}
      {begun.length === 0 ? null : (
        <FeatureList features={begun} label="Not done yet" onOpen={onOpen} />
      )}
      {could.length === 0 ? null : folded ? (
        <Fold title={`${String(could.length)} more you could use`}>
          {offer}
        </Fold>
      ) : (
        offer
      )}
      {on.length === 0 ? null : size === "card" ? (
        <Fold title={`${String(on.length)} on`}>{works}</Fold>
      ) : (
        works
      )}
    </div>
  )
}

/** Guided setup: the one next thing for this person, or what is on and what could be. */
export default function SetupCard({ params, size }: ThingProps) {
  const wanted = params["feature"]
  const [position, setPosition] = React.useState<Position | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [problem, setProblem] = React.useState<string | null>(null)
  /** The person has moved here, so taking the focus does not take it from the chat. */
  const moved = React.useRef(false)

  const { live, refresh } = useLive(
    loadSteps,
    (now, tries) => {
      if (now.status === "failed")
        return now.why === "expired" ? null : gentle(tries)
      if (now.status !== "ready") return null
      if (now.missedSince !== null) return gentle(tries)
      const at =
        position?.key == null ? undefined : findStep(now.value, position.key)
      return at !== undefined && waitsForMac(at) ? gentle(tries) : null
    },
    (setup) =>
      setPosition((at) =>
        at === null ? startAt(setup, wanted) : takeIn(setup, at)
      )
  )

  // Moving on takes away the button that was pressed; the keyboard then goes on from the card.
  const box = React.useRef<HTMLDivElement>(null)
  const shown = position?.key
  React.useEffect(() => {
    if (moved.current && document.activeElement === document.body)
      box.current?.focus()
  }, [shown])

  const onScreen =
    live.status === "ready" && position?.key != null
      ? findStep(live.value, position.key)
      : undefined
  useThingTitle(
    onScreen === undefined ? null : `Set up: ${onScreen.feature.title}`
  )

  if (live.status === "failed")
    return <CardFailed why={live.why} onRetry={refresh} />
  if (live.status === "loading" || position === null)
    return <CardLoading label="Loading setup…" />
  const setup = live.value
  const at = position.key === null ? undefined : findStep(setup, position.key)

  async function record(step: StepAt, state: "done" | "skipped") {
    setProblem(null)
    setBusy(true)
    const refused = refusalLine(
      await recordStep({ step: step.key, version: step.step.version, state })
    )
    setBusy(false)
    if (refused !== null) {
      setProblem(refused)
      return
    }
    moved.current = true
    setPosition((now) =>
      // Its check may have passed meanwhile, and the next step be on screen already.
      now?.key === step.key
        ? goOn(setup, now, state === "done" ? "done" : "later")
        : now
    )
    refresh()
  }
  const move = (next: Position) => {
    moved.current = true
    setProblem(null)
    setPosition(next)
  }

  return (
    <div ref={box} tabIndex={-1} className="flex flex-col gap-3 outline-none">
      <p role="status" data-region="setup" className="sr-only">
        {position.said}
      </p>
      {at === undefined ? (
        <Overview
          setup={setup}
          size={size}
          onContinue={() => move(startAt(setup))}
          onOpen={(id) => move(startAt(setup, id))}
        />
      ) : (
        <StepView
          at={at}
          busy={busy}
          onDone={() => void record(at, "done")}
          onLater={() => void record(at, "skipped")}
          onNext={() => move(goOn(setup, position, "next"))}
          onBack={() => move(goBack(setup, position))}
          onAsked={refresh}
        />
      )}
      {problem === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
      <NotHeard since={live.missedSince} />
    </div>
  )
}
