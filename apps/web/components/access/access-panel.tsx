"use client"

import * as React from "react"

import {
  ACCESS_AREAS,
  areaThing,
  AREA_WORDS,
  type AccessParty,
  type GateAccessGroup,
  type GateAccessRules,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Toggle } from "@eido/ui/components/toggle"
import { AccessBench, type TryAccess } from "@/components/access/access-bench"
import {
  AccessControls,
  type EditRules,
} from "@/components/access/access-controls"
import type { AccessSelection } from "@/components/access/access-graph"
import {
  areasOf,
  closePair,
  extrasOf,
  groupOf,
  levelAt,
  nameOf,
  placeOf,
  toggleArea,
} from "@/lib/access/draft"

const CHIP =
  "min-h-11 px-3.5 font-normal text-muted-foreground aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"

type PanelProps = {
  saved: GateAccessRules
  draft: GateAccessRules
  selection: AccessSelection
  party: AccessParty
  /** What eido recommends about the line just drawn. */
  advice: string | null
  onEdit: EditRules
  onRelease: () => void
  onSelect: (selection: AccessSelection) => void
  onTry: TryAccess
}

/** The controls for one pair, with what the party gets of an example above them. */
function PairControls({
  saved,
  draft,
  selection,
  party,
  advice,
  onEdit,
  onRelease,
  onSelect,
  onTry,
}: PanelProps) {
  const { area } = placeOf(draft, selection.thing, selection.area)
  return (
    <>
      {party.reads ? (
        <AccessBench
          key={`${selection.thing} ${area}`}
          rules={draft}
          thing={selection.thing}
          area={area}
          party={party}
          onTry={onTry}
          onArea={(next) => onSelect({ ...selection, area: next })}
        />
      ) : null}
      <AccessControls
        saved={saved}
        draft={draft}
        selection={{ ...selection, area }}
        party={party}
        onEdit={onEdit}
        onRelease={onRelease}
      />
      <p role="status" className="text-sm text-muted-foreground empty:hidden">
        {advice}
      </p>
    </>
  )
}

/** The panel beside the graph: one thing, one party, and everything about the line between them. */
export function AccessPanel({
  onChangeGroup,
  onRemoveGroup,
  ...props
}: PanelProps & {
  onChangeGroup: (group: GateAccessGroup) => void
  onRemoveGroup: (group: GateAccessGroup) => void
}) {
  const { draft, selection, party, onEdit } = props
  const id = React.useId()
  const group = groupOf(draft, selection.thing)
  const level = levelAt(
    draft,
    placeOf(draft, selection.thing, selection.area),
    party.id
  )
  const counts = group === undefined ? [] : areasOf(group)
  return (
    <>
      <h2 className="text-lg leading-tight font-semibold">
        {nameOf(draft, selection.thing)} → {party.name}
      </h2>
      <PairControls {...props} />
      {group === undefined ? null : (
        <div className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span id={`${id}-areas`}>Used in</span>
            <span className="font-medium">
              {counts.length === ACCESS_AREAS.length
                ? "Every area"
                : counts.length === 1
                  ? "1 area"
                  : `${String(counts.length)} areas`}
            </span>
          </div>
          <div
            role="group"
            aria-labelledby={`${id}-areas`}
            className="flex flex-wrap gap-1.5"
          >
            {ACCESS_AREAS.map((area) => {
              const on = counts.includes(area)
              return (
                <Toggle
                  key={area}
                  variant="outline"
                  pressed={on}
                  // It has to be looked for somewhere.
                  disabled={on && counts.length === 1}
                  onPressedChange={() => onEdit(toggleArea(draft, group, area))}
                  className={CHIP}
                >
                  {AREA_WORDS[area]}
                </Toggle>
              )
            })}
          </div>
          {group.kind === "topic" ? (
            <p className="text-sm text-muted-foreground">
              A topic is a guess. When Eido isn’t sure, it keeps the item back.
            </p>
          ) : null}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          className="min-h-11"
          disabled={(!party.reads || level.see === 0) && level.act === 0}
          onClick={() => onEdit(closePair(draft, selection, party.reads))}
        >
          Close access
        </Button>
        {group === undefined ? null : (
          <>
            <Button
              variant="ghost"
              className="min-h-11"
              onClick={() => onChangeGroup(group)}
            >
              Change {group.name}
            </Button>
            <Button
              variant="ghost"
              className="min-h-11"
              onClick={() => onRemoveGroup(group)}
            >
              Remove
            </Button>
          </>
        )}
      </div>
    </>
  )
}

const STEPS = 3

/** The same choices one at a time: who, what, then how much. */
export function AccessGuide({
  parties,
  onDone,
  ...props
}: PanelProps & {
  parties: readonly AccessParty[]
  /** `review`: the owner got to the end, so the changes are what to look at next. */
  onDone: (review: boolean) => void
}) {
  const { draft, selection, party, onSelect } = props
  const [step, setStep] = React.useState(1)
  const heading = React.useRef<HTMLHeadingElement>(null)
  React.useEffect(() => heading.current?.focus(), [step])
  const things = [...ACCESS_AREAS.map(areaThing), ...extrasOf(draft)]
  const title =
    step === 1
      ? "Who is it for?"
      : step === 2
        ? "What is it about?"
        : party.reads
          ? `How much should ${party.name} get, and do?`
          : `What may ${party.name} do?`
  return (
    <>
      <div className="flex items-baseline justify-between gap-3">
        <h2
          ref={heading}
          tabIndex={-1}
          className="text-lg leading-tight font-semibold outline-none"
        >
          {title}
        </h2>
        <span className="shrink-0 text-xs text-muted-foreground">
          {step} of {STEPS}
        </span>
      </div>
      {step === 1 ? (
        <div role="group" aria-label={title} className="flex flex-wrap gap-2">
          {parties.map((one) => (
            <Toggle
              key={one.id}
              variant="outline"
              pressed={one.id === selection.party}
              onPressedChange={() =>
                onSelect({ ...selection, party: one.id, by: "party" })
              }
              className={CHIP}
            >
              {one.name}
            </Toggle>
          ))}
        </div>
      ) : step === 2 ? (
        <div
          role="group"
          aria-label={title}
          className="flex max-h-80 flex-wrap gap-2 overflow-y-auto"
        >
          {things.map((thing) => (
            <Toggle
              key={thing}
              variant="outline"
              pressed={thing === selection.thing}
              onPressedChange={() =>
                onSelect({
                  ...selection,
                  thing,
                  by: "thing",
                  area: placeOf(draft, thing, selection.area).area,
                })
              }
              className={CHIP}
            >
              {nameOf(draft, thing)}
            </Toggle>
          ))}
        </div>
      ) : (
        <PairControls {...props} />
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          className="min-h-11"
          onClick={() => (step === 1 ? onDone(false) : setStep(step - 1))}
        >
          {step === 1 ? "Close" : "Back"}
        </Button>
        <Button
          className="min-h-11"
          onClick={() => (step === STEPS ? onDone(true) : setStep(step + 1))}
        >
          {step === STEPS ? "Review change" : "Next"}
        </Button>
      </div>
    </>
  )
}
