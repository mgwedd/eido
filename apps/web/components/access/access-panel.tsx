"use client"

import * as React from "react"

import {
  ACCESS_AREAS,
  AREA_WORDS,
  SENDER_KINDS,
  type AccessArea,
  type AccessParty,
  type GateAccessGroup,
  type GateAccessRules,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Toggle } from "@eido/ui/components/toggle"
import { AccessBench, type TryAccess } from "@/components/access/access-bench"
import {
  AccessControls,
  CHIP,
  type EditRules,
} from "@/components/access/access-controls"
import type { AccessSelection } from "@/components/access/access-graph"
import { AccessSentence } from "@/components/access/access-sentence"
import { InfoTip } from "@/components/info-tip"
import {
  areasFor,
  areasOf,
  closePair,
  groupOf,
  levelAt,
  lineOf,
  nameOf,
  onlyCloses,
  partsOf,
  placeOf,
  removeLine,
  toggleArea,
} from "@/lib/access/draft"
import { kindChoice, type Filled, type RulePick } from "@/lib/access/sentence"

type PanelProps = {
  saved: GateAccessRules
  draft: GateAccessRules
  selection: AccessSelection
  party: AccessParty
  parties: readonly AccessParty[]
  /** What eido recommends about the line just drawn. */
  advice: string | null
  onEdit: EditRules
  onRelease: () => void
  onSelect: (selection: AccessSelection) => void
  onFill: (filled: Filled) => void
  /** Adds a topic or a sender for a blank of the sentence. */
  onAdd: (blank: "topic" | "who") => void
  onTry: TryAccess
}

/** What sets this kind of rule apart, for the button beside its sentence. */
function tipFor(
  rules: GateAccessRules,
  thing: string
): { label: string; text: string } | undefined {
  const { topic, who } = partsOf(rules, thing) ?? {}
  if (onlyCloses(rules, thing))
    return {
      label: "About this kind of sender",
      text: "Anyone can be this, so it only takes away. It never gets more than the area gives.",
    }
  if (topic !== undefined)
    return {
      label: "About topics",
      text: "A topic is a guess. When Eido isn’t sure it keeps the item back, and a topic never lets a step skip asking you.",
    }
  if (who?.kind === "sender")
    return {
      label: "About this kind of sender",
      text: "Eido goes by the mail you sent yourself, never by what a sender says.",
    }
  return undefined
}

/** The rule in words, what the party gets of an example, and the dials: one line, three ways. */
function PairControls({
  saved,
  draft,
  selection,
  party,
  parties,
  advice,
  onEdit,
  onRelease,
  onSelect,
  onFill,
  onAdd,
  onTry,
}: PanelProps) {
  const { area } = placeOf(draft, selection.thing, selection.area)
  const shown = { ...selection, area }
  const tip = tipFor(draft, selection.thing)
  return (
    <>
      <div className="flex items-start justify-between gap-1">
        <AccessSentence
          rules={draft}
          at={shown}
          parties={parties}
          onFill={onFill}
          onAdd={onAdd}
        />
        {tip === undefined ? null : (
          <InfoTip label={tip.label}>{tip.text}</InfoTip>
        )}
      </div>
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
        selection={shown}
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

/** The line in a card: the rule in words, and what eido recommends about one just drawn. */
export function AccessLine({
  draft,
  selection,
  party,
  parties,
  advice,
  onFill,
  onAdd,
}: PanelProps) {
  return (
    <>
      <h2 className="sr-only">
        {nameOf(draft, selection.thing)} → {party.name}
      </h2>
      <AccessSentence
        rules={draft}
        at={{
          ...selection,
          area: placeOf(draft, selection.thing, selection.area).area,
        }}
        parties={parties}
        onFill={onFill}
        onAdd={onAdd}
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
      <h2 className="sr-only">
        {nameOf(draft, selection.thing)} → {party.name}
      </h2>
      <PairControls {...props} />
      {group === undefined ||
      // Someone who counts everywhere is narrowed in the sentence.
      (group.kind !== "topic" &&
        counts.length === ACCESS_AREAS.length) ? null : (
        <div className="flex flex-col gap-2">
          <span id={`${id}-areas`} className="text-sm">
            {group.kind === "topic" ? "Looked for in" : "Counts in"}
          </span>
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
        {lineOf(draft, selection) === undefined ? null : (
          <Button
            variant="ghost"
            className="min-h-11"
            onClick={() => onEdit(removeLine(draft, selection))}
          >
            Remove rule
          </Button>
        )}
        {group === undefined ? null : (
          <>
            {group.kind === "sender" ? null : (
              <Button
                variant="ghost"
                className="min-h-11"
                onClick={() => onChangeGroup(group)}
              >
                Change {group.name}
              </Button>
            )}
            <Button
              variant="ghost"
              className="min-h-11"
              onClick={() => onRemoveGroup(group)}
            >
              {group.kind === "sender"
                ? "Remove from the graph"
                : `Remove ${group.name}`}
            </Button>
          </>
        )}
      </div>
    </>
  )
}

const TITLES = [
  "Who is it for?",
  "Where?",
  "From whom, and about what?",
] as const
const STEPS = TITLES.length + 1

type Option = { id: string; name: string; disabled?: boolean }

/** One of a few, as chips. */
function Options({
  label,
  options,
  value,
  onPick,
}: {
  label: string
  options: readonly Option[]
  value: string | undefined
  onPick: (id: string) => void
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="flex max-h-80 flex-wrap gap-2 overflow-y-auto"
    >
      {options.map((option) => (
        <Toggle
          key={option.id}
          variant="outline"
          pressed={option.id === value}
          disabled={option.disabled === true}
          onPressedChange={() => onPick(option.id)}
          className={CHIP}
        >
          {option.name}
        </Toggle>
      ))}
    </div>
  )
}

const ANYONE = "anyone"
const ANY_TOPIC = "any topic"

/**
 * The same choices one at a time: who it is for, where, from which kind of sender and about which
 * topic, then how much. It asks for kinds and topics, never for a name: one general rule does what
 * many for names would.
 */
export function AccessGuide({
  onPlace,
  onDone,
  ...props
}: PanelProps & {
  /**
   * Shows the rule at these blanks and says whether the guide made it. `again`: the one on screen
   * is the guide's own, so it moves there.
   */
  onPlace: (pick: RulePick, again: boolean) => boolean
  /** `review`: the owner got to the end, so the changes are what to look at next. */
  onDone: (review: boolean) => void
}) {
  const { draft, selection, parties } = props
  const [step, setStep] = React.useState(1)
  const [pick, setPick] = React.useState<RulePick & { area: AccessArea }>({
    party: selection.party,
    area: selection.area,
  })
  /** Whether the line on the last step is one the guide made. */
  const [made, setMade] = React.useState(false)
  const heading = React.useRef<HTMLHeadingElement>(null)
  React.useEffect(() => heading.current?.focus(), [step])
  const party = parties.find((one) => one.id === pick.party) ?? props.party
  const title =
    TITLES[step - 1] ??
    (party.reads
      ? `How much should ${party.name} get, and do?`
      : `What may ${party.name} do?`)
  const topics = draft.groups.filter((group) => group.kind === "topic")

  function next() {
    if (step === STEPS) return onDone(true)
    if (step === STEPS - 1) setMade(onPlace(pick, made))
    setStep(step + 1)
  }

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
        <Options
          label={title}
          options={parties}
          value={pick.party}
          onPick={(id) => setPick({ ...pick, party: id })}
        />
      ) : step === 2 ? (
        <Options
          label={title}
          options={ACCESS_AREAS.map((area) => ({
            id: area,
            name: AREA_WORDS[area],
          }))}
          value={pick.area}
          onPick={(id) => {
            const area = ACCESS_AREAS.find((one) => one === id)
            // A topic may not be looked for there.
            if (area !== undefined) setPick({ party: pick.party, area })
          }}
        />
      ) : step === 3 ? (
        <>
          <Options
            label="From whom"
            options={[
              { id: ANYONE, name: "Anyone" },
              ...SENDER_KINDS.map(({ id, name }) => ({
                id: kindChoice(id),
                name,
              })),
            ]}
            value={pick.who ?? ANYONE}
            onPick={(id) =>
              setPick({ ...pick, who: id === ANYONE ? undefined : id })
            }
          />
          <Options
            label="About what"
            options={[
              { id: ANY_TOPIC, name: "Any topic" },
              ...topics.map((topic) => ({
                id: topic.id,
                name: topic.name,
                disabled: areasFor({ area: pick.area, topic }).length === 0,
              })),
            ]}
            value={pick.topic ?? ANY_TOPIC}
            onPick={(id) =>
              setPick({ ...pick, topic: id === ANY_TOPIC ? undefined : id })
            }
          />
        </>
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
        <Button className="min-h-11" onClick={next}>
          {step === STEPS ? "Review change" : "Next"}
        </Button>
      </div>
    </>
  )
}
