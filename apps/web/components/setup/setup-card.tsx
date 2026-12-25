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
import { Bullet, Headline, StepLine } from "@/components/setup/marks"
import { useThingTitle, type ThingProps } from "@/components/things/context"
import type { Mark } from "@/components/things/marks"
import { useHeadingFocus } from "@/hooks/use-heading-focus"
import { gentle, useLive } from "@/hooks/use-live"
import { putDefaultsOff } from "@/hooks/use-access-review"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { ON_THE_DAY } from "@/lib/setup/notices"
import {
  broken,
  findStep,
  forPerson,
  goBack,
  goOn,
  leftForLater,
  loadSteps,
  progress,
  recordStep,
  refusalLine,
  startAt,
  startLater,
  takeIn,
  titleOf,
  waitingWords,
  type Position,
  type SetupFeature,
  type StepAt,
} from "@/lib/setup/setup"
import { count } from "@/lib/setup/words"
import { thingHref } from "@/lib/things"

/** Dashed only while a step of it waits for the person; what they left or never began stays quiet. */
const markOf = (setup: GateSetup, { id, state }: SetupFeature): Mark =>
  forPerson(setup).some(({ feature }) => feature.id === id)
    ? "waits"
    : state === "on"
      ? "so"
      : "past"

type HeadingRef = React.Ref<HTMLHeadingElement>

/** Nothing on the page moves by itself unless the Mac can prove the step. */
const waitsForMac = ({ step }: StepAt): boolean =>
  !step.ticks && step.state !== "done"

/** Where this step stands: its feature, how many there are, and a line in as many pieces. */
function Place({ setup, position }: { setup: GateSetup; position: Position }) {
  const { place, steps } = progress(setup, position)
  const feature = steps[place - 1]?.feature
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start justify-between gap-3 text-sm text-muted-foreground">
        <span className="flex min-w-0 items-start gap-1">
          <span className="min-w-0 break-words">{feature?.title}</span>
          {feature === undefined ? null : (
            <InfoTip label={`About ${feature.title}`}>{feature.tip}</InfoTip>
          )}
        </span>
        {steps.length > 1 ? (
          <span className="shrink-0 tabular-nums">
            <span className="sr-only">Step </span>
            {place} of {steps.length}
          </span>
        ) : null}
      </div>
      {steps.length > 1 ? (
        <StepLine
          marks={steps.map(({ key, step }) =>
            step.state === "done"
              ? "so"
              : key === position.key
                ? "waits"
                : "past"
          )}
        />
      ) : null}
    </div>
  )
}

/** Why a saved setting did not stick, for the step that would save it again. */
const putBack = (setup: GateSetup, { step }: StepAt) =>
  step.action.kind === "setting" && step.state !== "done"
    ? setup.problems.find(
        ({ check, code }) => check === "mac.settings" && code === "put-back"
      )
    : undefined

function StepView({
  setup,
  position,
  at,
  busy,
  heading,
  onDone,
  onLater,
  onNext,
  onBack,
  onAsked,
}: {
  setup: GateSetup
  position: Position
  at: StepAt
  busy: boolean
  heading: HeadingRef
  onDone: () => void
  onLater: () => void
  onNext: () => void
  onBack: () => void
  onAsked: () => void
}) {
  const { step } = at
  const title = React.useId()
  const done = step.state === "done"
  const elsewhere =
    waitsForMac(at) && ["terminal", "mac", "link"].includes(step.action.kind)
  const undone = putBack(setup, at)
  return (
    <section aria-labelledby={title} className="flex flex-col gap-4">
      <Place setup={setup} position={position} />
      <div className="flex flex-col gap-1.5">
        <div className="flex items-start gap-1">
          <h3
            ref={heading}
            id={title}
            tabIndex={-1}
            className="min-w-0 font-heading text-base font-medium outline-none"
          >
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
        {step.how === undefined || done ? null : (
          <p className="text-sm text-muted-foreground">{step.how}</p>
        )}
      </div>
      {undone === undefined ? null : (
        <p role="alert" className="text-sm">
          {undone.says} {undone.means}
        </p>
      )}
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
          <Bullet mark="so" />
          Done
        </p>
      ) : elsewhere ? (
        <p className="flex items-start gap-2 text-sm text-muted-foreground">
          <Bullet mark="waits" />
          eido notices when this is done.
        </p>
      ) : null}
      {/* Each button keeps its place from step to step, so a second tap never lands on another. */}
      <div className="flex flex-wrap items-center gap-2 border-t pt-3">
        <Button
          variant="ghost"
          onClick={onBack}
          className="-ml-3 h-11 px-3 text-muted-foreground"
        >
          <ChevronLeft aria-hidden />
          Back
        </Button>
        {done ? null : (
          <Button
            variant="ghost"
            disabled={busy}
            focusableWhenDisabled
            onClick={onLater}
            className="h-11 px-3 text-muted-foreground aria-disabled:opacity-50"
          >
            Later
          </Button>
        )}
        {done ? (
          <Button
            variant="outline"
            onClick={onNext}
            className="ml-auto h-11 px-4"
          >
            Next
          </Button>
        ) : step.ticks ? (
          <Button
            variant="outline"
            disabled={busy}
            focusableWhenDisabled
            onClick={onDone}
            className="ml-auto h-11 px-4 aria-disabled:opacity-50"
          >
            Done
          </Button>
        ) : null}
      </div>
    </section>
  )
}

const doneCount = (feature: SetupFeature): number =>
  feature.steps.filter(({ state }) => state === "done").length

function FeatureRow({
  feature,
  mark,
  onOpen,
}: {
  feature: SetupFeature
  mark: Mark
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
    <li className="flex min-h-12 flex-wrap items-center gap-x-2.5 py-0.5">
      {/* With large text the state goes under the name, so no word is cut in two. */}
      <span className="flex min-w-0 flex-1 basis-36 items-center gap-2.5">
        <Bullet mark={mark} />
        <span className="flex min-w-0 items-center gap-1">
          <span className="min-w-0 text-sm break-words">{feature.title}</span>
          <InfoTip label={`About ${feature.title}`}>{feature.tip}</InfoTip>
        </span>
      </span>
      {open ? (
        <Button
          variant="ghost"
          onClick={() => onOpen(feature.id)}
          aria-label={`Set up ${feature.title}, ${state}`}
          className="-mr-2 ml-auto h-11 px-2 font-normal text-muted-foreground tabular-nums"
        >
          {state}
          <ChevronRight aria-hidden />
        </Button>
      ) : (
        // As far from the edge as a state with an arrow after it.
        <span className="mr-5.5 ml-auto text-sm text-muted-foreground">
          {state}
        </span>
      )}
    </li>
  )
}

function FeatureList({
  setup,
  features,
  label,
  onOpen,
}: {
  setup: GateSetup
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
        <FeatureRow
          key={feature.id}
          feature={feature}
          mark={markOf(setup, feature)}
          onOpen={onOpen}
        />
      ))}
    </ul>
  )
}

/** What is left, and never that all is done while something was only put off. */
function standing(
  setup: GateSetup,
  left: number,
  later: number
): { text: string; mark: Mark } {
  if (left > 0) return { text: waitingWords(setup, left), mark: "waits" }
  return later > 0
    ? { text: `${count(later, "step")} left for later`, mark: "past" }
    : { text: "Setup is done", mark: "so" }
}

function Overview({
  setup,
  size,
  finished,
  heading,
  onContinue,
  onLater,
  onOpen,
}: {
  setup: GateSetup
  /** The step that was just done, when nothing came after it. */
  finished: string | null
  size: ThingProps["size"]
  heading: HeadingRef
  onContinue: () => void
  onLater: () => void
  onOpen: (id: string) => void
}) {
  const left = forPerson(setup).length
  const later = leftForLater(setup).length
  const now = standing(setup, left, later)
  const wrong = broken(setup).length
  const on = setup.features.filter(({ state }) => state === "on")
  const begun = setup.features.filter(
    ({ state, needed }) => state === "part" || (state === "off" && needed)
  )
  const could = setup.features.filter(
    ({ state, needed }) => state === "off" && !needed
  )
  const offer = (
    <FeatureList
      setup={setup}
      features={could}
      label="Not in use"
      onOpen={onOpen}
    />
  )
  const works = (
    <FeatureList setup={setup} features={on} label="On" onOpen={onOpen} />
  )
  return (
    <div className="flex flex-col gap-4">
      {finished === null ? null : (
        <p className="flex items-start gap-2.5 text-sm">
          <Bullet mark="so" />
          <span className="min-w-0">Done: {finished}</span>
        </p>
      )}
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-2">
        <Headline ref={heading} mark={now.mark}>
          {now.text}
        </Headline>
        {left > 0 ? (
          <Button onClick={onContinue} className="h-11 px-4">
            Continue
          </Button>
        ) : later > 0 ? (
          <Button variant="outline" onClick={onLater} className="h-11 px-4">
            Continue
          </Button>
        ) : null}
      </div>
      {wrong === 0 ? null : (
        <Link
          href={thingHref("health")}
          className="-my-2 flex min-h-11 items-center gap-2.5 rounded-lg text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <Bullet mark="waits" />
          <span className="flex-1">
            {count(wrong, "thing needs", "things need")} a look
          </span>
          <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
        </Link>
      )}
      {begun.length === 0 ? null : (
        <FeatureList
          setup={setup}
          features={begun}
          label="Not done yet"
          onOpen={onOpen}
        />
      )}
      {/* In the chat the long lists wait behind one press each; full size shows everything. */}
      {could.length === 0 ? null : size === "card" ? (
        <Fold
          title={`${String(could.length)} more ${could.length === 1 ? "thing" : "things"} eido can do`}
        >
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

  // An answer given in another card, such as who gets what, moves this one on at once.
  const changed = useSettingsChanged(refresh)
  const { box, heading, tell } = useHeadingFocus(position?.key ?? "")
  useThingTitle(
    live.status === "ready" && position !== null
      ? titleOf(live.value, position)
      : null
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
    // The day asks the same; what was put off here is put off there.
    if (step.key === ON_THE_DAY && state === "skipped") {
      putDefaultsOff()
      changed()
    }
    tell("moved")
    setPosition((now) =>
      // Its check may have passed meanwhile, and the next step be on screen already.
      now?.key === step.key
        ? goOn(setup, now, state === "done" ? "done" : "later")
        : now
    )
    refresh()
  }
  const move = (next: Position) => {
    tell("moved")
    setProblem(null)
    setPosition(next)
  }

  return (
    <div {...box} className="flex flex-col gap-3">
      <p role="status" data-region="setup" className="sr-only">
        {position.said}
      </p>
      {at === undefined ? (
        <Overview
          setup={setup}
          size={size}
          finished={position.finished}
          heading={heading}
          onContinue={() => move(startAt(setup))}
          onLater={() => move(startLater(setup))}
          onOpen={(id) => move(startAt(setup, id))}
        />
      ) : (
        <StepView
          setup={setup}
          position={position}
          at={at}
          busy={busy}
          heading={heading}
          onDone={() => void record(at, "done")}
          onLater={() => void record(at, "skipped")}
          onNext={() => move(goOn(setup, position, "next"))}
          onBack={() => move(goBack(setup, position))}
          onAsked={() => {
            tell("asked")
            refresh()
          }}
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
