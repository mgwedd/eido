"use client"

import * as React from "react"

import { Plus, X } from "lucide-react"

import {
  ACCESS_AREAS,
  actInWords,
  actTip,
  areasInWords,
  AREA_WORDS,
  groupAreas,
  isModelParty,
  mostAct,
  parseThing,
  possibleAreas,
  seeInWords,
  SENDER_KINDS,
  type AccessArea,
  type AccessParty,
  type GateAccessGroup,
  type GateAccessRules,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Toggle } from "@eido/ui/components/toggle"
import { shortList } from "@/components/access/access-bar"
import { AccessBench, type TryAccess } from "@/components/access/access-bench"
import {
  AccessControls,
  CHIP,
  type EditRules,
} from "@/components/access/access-controls"
import { Holdings } from "@/components/access/access-holdings"
import { MenuRow, TickItems } from "@/components/access/access-menu"
import { AccessSentence } from "@/components/access/access-sentence"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { InfoTip } from "@/components/info-tip"
import { aboutWords, guessWords, ruleName } from "@/lib/access/changes"
import {
  groupOf,
  levelAt,
  lineOf,
  onlyCloses,
  partsOf,
  placeOf,
  removeLine,
  toggleArea,
  type Still,
  type AccessPair,
} from "@/lib/access/draft"
import { holdingsOf } from "@/lib/access/holdings"
import {
  kindChoice,
  type Filled,
  type RulePick,
  type ShownPair,
} from "@/lib/access/sentence"

type RuleProps = {
  saved: GateAccessRules
  draft: GateAccessRules
  selection: ShownPair
  party: AccessParty
  parties: readonly AccessParty[]
  onEdit: EditRules
  onRelease: () => void
  onSelect: (selection: ShownPair) => void
  onFill: (filled: Filled) => void
  /** Adds a topic or a sender for a blank of the sentence, under the name typed there. */
  onAdd: (blank: "topic" | "who", name: string) => void
  onTry: TryAccess
}

/** What to know about this kind of rule, for the buttons beside its sentence. */
function tipsFor(
  rules: GateAccessRules,
  { thing, party }: AccessPair,
  area: AccessArea
): { label: string; text: string }[] {
  const { topic, who } = partsOf(rules, thing) ?? {}
  const { act } = levelAt(rules, placeOf(rules, thing, area), party)
  const limits = act === 2 ? actTip(party, area) : undefined
  const kind = "About this kind of sender"
  const tips = onlyCloses(rules, thing)
    ? [
        {
          label: kind,
          text: "Anyone can be this, so it only takes away. It never gets more than the area gives.",
        },
      ]
    : topic !== undefined
      ? [
          {
            label: "About topics",
            text: "A topic is a guess. When eido isn’t sure it keeps the item back, and a topic never lets a change skip asking you.",
          },
        ]
      : who?.kind === "sender"
        ? [
            {
              label: kind,
              text: "It goes by the mail you sent yourself, never by what a sender says.",
            },
          ]
        : []
  return limits === undefined
    ? tips
    : [...tips, { label: "About what goes without asking", text: limits }]
}

const Tips = ({ draft, selection }: Pick<RuleProps, "draft" | "selection">) => (
  <span className="ml-auto flex shrink-0 gap-6">
    {tipsFor(
      draft,
      selection,
      placeOf(draft, selection.thing, selection.area).area
    ).map(({ label, text }) => (
      <InfoTip key={label} label={label}>
        {text}
      </InfoTip>
    ))}
  </span>
)

/**
 * Whose items the rule is about, what a wrong guess would do when it is about a topic, and what eido
 * recommends.
 */
function Remarks({
  draft,
  selection,
  advice,
}: Pick<RuleProps, "draft" | "selection"> & { advice: string | null }) {
  const guess = guessWords(
    draft,
    selection,
    placeOf(draft, selection.thing, selection.area).area
  )
  return (
    <>
      <div className="text-sm empty:hidden">
        <Holdings holdings={holdingsOf(draft, selection.thing)} />
      </div>
      {guess === undefined ? null : <p className="text-sm">{guess}</p>}
      <p role="status" className="text-sm text-muted-foreground empty:hidden">
        {advice}
      </p>
    </>
  )
}

/** The rule in words, to change in place, with what there is to say about it. */
function Sentence({
  draft,
  selection,
  parties,
  advice,
  onFill,
  onAdd,
}: Pick<RuleProps, "draft" | "selection" | "parties" | "onFill" | "onAdd"> & {
  /** What eido recommends about the rule just drawn. */
  advice: string | null
}) {
  const { area } = placeOf(draft, selection.thing, selection.area)
  return (
    <>
      <div className="flex items-start justify-between gap-1">
        <AccessSentence
          rules={draft}
          at={{ ...selection, area }}
          parties={parties}
          onFill={onFill}
          onAdd={onAdd}
        />
        <Tips draft={draft} selection={selection} />
      </div>
      <Remarks draft={draft} selection={selection} advice={advice} />
    </>
  )
}

/** "Stop all email for Claude": what the button takes away, by name. */
function stopWords(
  rules: GateAccessRules,
  thing: string,
  party: AccessParty
): string {
  const parsed = parseThing(thing)
  const about = aboutWords(rules, thing)
  if (parsed?.kind === "area") {
    const area = areasInWords([parsed.area])
    if (!party.reads) return `Stop ${party.name} changing ${area}`
    return parsed.area === "calendar"
      ? `Stop the whole calendar for ${party.name}`
      : `Stop all ${area} for ${party.name}`
  }
  if (parsed?.kind === "item") return `Stop this item for ${party.name}`
  return party.reads
    ? `Stop everything ${about} for ${party.name}`
    : `Stop ${party.name} changing anything ${about}`
}

/** "every word about Garden in email". */
function stillWords(rules: GateAccessRules, { pair, areas }: Still): string {
  const { topic, who, item } = partsOf(rules, pair.thing) ?? {}
  const [area = "email"] = areas
  const { see, act } = levelAt(
    rules,
    placeOf(rules, pair.thing, area),
    pair.party
  )
  const reads = see > 0
  return [
    reads ? `gets ${seeInWords(see, area)}` : actInWords(pair.party, area, act),
    item === undefined ? "" : " of one item",
    topic === undefined ? "" : ` about ${topic.name}`,
    who === undefined ? "" : ` from ${who.name}`,
    ` in ${areasInWords(areas)}`,
  ].join("")
}

/** The rule on screen and what can be done with it as a whole. */
export function RuleHead({
  advice,
  waiting,
  stops,
  still,
  busy,
  onNew,
  onStop,
  onPutBack,
  onClose,
  compact,
  ...props
}: RuleProps & {
  advice: string | null
  /** In a card: its name, what goes on beside it and the way back. The rest is at full size. */
  compact: boolean
  /**
   * How many waiting changes the buttons let go of; "some" when only the gate could tell which of
   * those that wait. Undefined when nothing says.
   */
  waiting: number | "some" | undefined
  /** The rule gives something that one press can stop. */
  stops: boolean
  /** The rules that go on giving something though this one is closed. */
  still: readonly Still[]
  busy: boolean
  /** Starts another rule beside this one. */
  onNew: () => void
  /** Closes what these are about, at once where it is in force. */
  onStop: (pairs: readonly AccessPair[]) => Promise<void>
  /** Puts what was closed since the last signature in the draft. Absent when nothing here was. */
  onPutBack?: () => void
  /** Closes this, not the access. */
  onClose: () => void
}) {
  const { saved, draft, selection, party, onEdit } = props
  const { thing } = selection
  const drawn = lineOf(draft, selection) !== undefined
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <h2
          {...(compact ? { "data-sentence": true, tabIndex: -1 } : {})}
          className="text-base font-medium outline-none"
        >
          {ruleName(draft, selection)}
        </h2>
        {compact ? <Tips draft={draft} selection={selection} /> : null}
        <Button
          variant="ghost"
          size="icon"
          aria-label="Close this rule"
          className="size-11 shrink-0"
          onClick={onClose}
        >
          <X aria-hidden />
        </Button>
      </div>
      {compact ? (
        <Remarks draft={draft} selection={selection} advice={advice} />
      ) : (
        <Sentence {...props} advice={advice} />
      )}
      {still.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 text-sm">
          <p>
            {party.name} still{" "}
            {shortList(
              still.map((one) => stillWords(draft, one)),
              " and "
            )}
            .
          </p>
          <Button
            variant="outline"
            size="sm"
            className="min-h-11"
            disabled={busy}
            onClick={() => void onStop(still.map(({ pair }) => pair))}
          >
            {still.length === 1 ? "Stop that too" : "Stop those too"}
          </Button>
        </div>
      ) : null}
      {waiting !== undefined && waiting !== 0 ? (
        <p className="text-sm">
          {waiting === "some"
            ? "Stopping it can drop changes waiting for you."
            : `Stopping it drops ${waiting === 1 ? "1 change" : `${String(waiting)} changes`} waiting for you.`}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2 empty:hidden">
        {stops ? (
          <ConfirmButton
            strength="tap"
            action={stopWords(draft, thing, party)}
            variant="outline"
            className="min-h-11"
            busy={busy}
            onConfirm={() => onStop([{ thing, party: party.id }])}
          />
        ) : null}
        {onPutBack === undefined ? null : (
          <Button variant="outline" className="min-h-11" onClick={onPutBack}>
            Put back
          </Button>
        )}
        {compact ? null : (
          <Button variant="outline" className="min-h-11" onClick={onNew}>
            <Plus aria-hidden />
            New rule
          </Button>
        )}
        {drawn && !compact ? (
          <Button
            variant="ghost"
            className="min-h-11"
            onClick={() => onEdit(removeLine(draft, selection))}
          >
            {lineOf(saved, selection) === undefined
              ? "Cancel rule"
              : "Remove rule"}
          </Button>
        ) : null}
      </div>
    </>
  )
}

/** What sets the rule, and what the party gets of an example with it. */
function RuleDetails({
  compact,
  draft,
  selection,
  party,
  onEdit,
  onRelease,
  onSelect,
  onTry,
}: RuleProps & { compact: boolean }) {
  const { area } = placeOf(draft, selection.thing, selection.area)
  return (
    <>
      <AccessControls
        draft={draft}
        selection={{ ...selection, area }}
        party={party}
        onEdit={onEdit}
        onRelease={onRelease}
      />
      {party.reads && !compact ? (
        <AccessBench
          // Another party's answer never shows under this one's name.
          key={`${party.id} ${selection.thing} ${area}`}
          rules={draft}
          thing={selection.thing}
          area={area}
          party={party}
          onTry={onTry}
          onArea={(next) => onSelect({ ...selection, area: next })}
        />
      ) : null}
    </>
  )
}

/** The rest of the rule: its test and settings, and the topic or sender it is about. */
export function RuleRest({
  onChangeGroup,
  onRemoveGroup,
  ...props
}: RuleProps & {
  /** In a card: what sets the rule, and nothing else. */
  compact: boolean
  onChangeGroup: (group: GateAccessGroup) => void
  onRemoveGroup: (group: GateAccessGroup) => void
}) {
  const { draft, selection, compact, onEdit } = props
  const group = compact ? undefined : groupOf(draft, selection.thing)
  const counts = group === undefined ? [] : groupAreas(group)
  const possible = group === undefined ? [] : possibleAreas(group)
  return (
    <>
      <RuleDetails {...props} />
      {group === undefined ||
      // Someone who counts everywhere they can is narrowed in the sentence.
      (group.kind !== "topic" && counts.length === possible.length) ? null : (
        <MenuRow
          label={group.kind === "topic" ? "Looks in" : "Counts in"}
          value={counts.map((area) => AREA_WORDS[area]).join(", ")}
        >
          <TickItems
            options={possible.map((area) => ({
              value: area,
              text: AREA_WORDS[area],
            }))}
            picked={counts}
            // It has to be looked for somewhere.
            locked={counts.length === 1 ? counts : []}
            onChange={(_, area) => onEdit(toggleArea(draft, group, area))}
          />
        </MenuRow>
      )}
      {group === undefined ? null : (
        <div className="flex flex-wrap gap-2">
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
              ? "Remove this kind of sender"
              : `Remove ${group.name}`}
          </Button>
        </div>
      )}
    </>
  )
}

const TITLES = [
  "Who is it for?",
  "Where?",
  "From whom, and about what?",
] as const
const STEPS = TITLES.length + 1
/** How many people and companies the guide lists; the sentence has a search for the rest. */
const FEW = 12

type Option = { id: string; name: string }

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
/** The step that asks from whom and about what: a new rule for the party and area on screen. */
export const NEW_RULE = 3
/** What the guide has been told so far. */
export type GuidePick = RulePick & { area: AccessArea }

/**
 * The same choices one at a time: who it is for, where, from which kind of sender and about which
 * topic, then how much. It leads with kinds and topics: one general rule does what many for names
 * would.
 */
export function AccessGuide({
  from = 1,
  resume,
  advice,
  onAddTo,
  onPlace,
  onDone,
  ...props
}: RuleProps & {
  /** The first step, which Cancel leaves from. */
  from?: number
  /** What was picked before something was added for it. */
  resume?: GuidePick
  advice: string | null
  /** Adds a topic or a sender, and comes back to this step with it picked. */
  onAddTo: (blank: "topic" | "who", pick: GuidePick) => void
  /**
   * Shows the rule at these blanks and says whether the guide made it. `again`: the one on screen
   * is the guide's own, so it moves there.
   */
  onPlace: (pick: RulePick, again: boolean) => boolean
  /** `review`: the owner got to the end, so the changes are what to look at next. */
  onDone: (review: boolean) => void
}) {
  const { draft, selection, parties } = props
  const [step, setStep] = React.useState(resume === undefined ? from : NEW_RULE)
  const [pick, setPick] = React.useState<GuidePick>(
    resume ?? { party: selection.party, area: selection.area }
  )
  /** Whether the rule on the last step is one the guide made. */
  const [made, setMade] = React.useState(false)
  const heading = React.useRef<HTMLHeadingElement>(null)
  React.useEffect(() => heading.current?.focus(), [step])
  const party = parties.find((one) => one.id === pick.party) ?? props.party
  const title =
    TITLES[step - 1] ??
    (isModelParty(party.id)
      ? `How much should ${party.name} get, and when?`
      : party.reads
        ? `How much should ${party.name} get, and do?`
        : `What may ${party.name} do?`)
  const topics = draft.groups.filter((group) => group.kind === "topic")
  // Where a party neither gets nor does anything, there would be nothing to set.
  const areas = ACCESS_AREAS.filter(
    (area) => party.reads || mostAct(party.id, area) > 0
  )
  const senders = SENDER_KINDS.filter(({ id }) =>
    possibleAreas({ kind: "sender", match: [id] }).includes(pick.area)
  )
  const people = draft.groups.filter(
    (group) =>
      (group.kind === "person" || group.kind === "company") &&
      possibleAreas(group).includes(pick.area)
  )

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
          onPick={(id) => {
            const [first] = ACCESS_AREAS.filter(
              (area) =>
                parties.find((one) => one.id === id)?.reads === true ||
                mostAct(id, area) > 0
            )
            setPick({
              party: id,
              area:
                mostAct(id, pick.area) === 0 && id === "eido"
                  ? (first ?? pick.area)
                  : pick.area,
            })
          }}
        />
      ) : step === 2 ? (
        <Options
          label={title}
          options={areas.map((area) => ({
            id: area,
            name: AREA_WORDS[area],
          }))}
          value={pick.area}
          onPick={(id) => {
            const area = ACCESS_AREAS.find((one) => one === id)
            // A kind of sender may not be known there.
            if (area !== undefined)
              setPick({
                party: pick.party,
                area,
                ...(pick.topic === undefined ? {} : { topic: pick.topic }),
              })
          }}
        />
      ) : step === 3 ? (
        <>
          <p className="text-sm text-muted-foreground">
            {party.name}, {AREA_WORDS[pick.area]}
          </p>
          <Options
            label="From whom"
            options={[
              { id: ANYONE, name: "Anyone" },
              ...senders.map(({ id, name }) => ({
                id: kindChoice(id),
                name,
              })),
              ...people.slice(0, FEW),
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
                name: topic.areas.includes(pick.area)
                  ? topic.name
                  : `${topic.name} (adds ${AREA_WORDS[pick.area]})`,
              })),
            ]}
            value={pick.topic ?? ANY_TOPIC}
            onPick={(id) =>
              setPick({ ...pick, topic: id === ANY_TOPIC ? undefined : id })
            }
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="ghost"
              className="min-h-11"
              onClick={() => onAddTo("topic", pick)}
            >
              Add a topic
            </Button>
            {possibleAreas({ kind: "person", match: [] }).includes(
              pick.area
            ) ? (
              <Button
                variant="ghost"
                className="min-h-11"
                onClick={() => onAddTo("who", pick)}
              >
                Add someone
              </Button>
            ) : null}
          </div>
        </>
      ) : (
        <>
          <Sentence {...props} advice={advice} />
          <RuleDetails {...props} compact={false} />
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          className="min-h-11"
          onClick={() => (step === from ? onDone(false) : setStep(step - 1))}
        >
          {step === from ? "Cancel" : "Back"}
        </Button>
        <Button className="min-h-11" onClick={next}>
          {step === STEPS ? "Done" : "Next"}
        </Button>
      </div>
    </>
  )
}
