"use client"

import * as React from "react"

import {
  ACCESS_AREAS,
  ACCESS_HIDES,
  ACCESS_WHENS,
  areasInWords,
  AREA_WORDS,
  groupAreas,
  HIDE_WORDS,
  possibleAreas,
  SENDER_KINDS,
  WHEN_WORDS,
  type AccessParty,
  type GateAccessGroup,
  type GateAccessRules,
  type RuleBlank,
} from "@eido/schemas"
import {
  Combobox,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
} from "@eido/ui/components/combobox"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@eido/ui/components/dropdown-menu"
import { cn } from "@eido/ui/lib/utils"
import {
  actLimit,
  areasFor,
  levelAt,
  placeOf,
  readLimit,
  whenLimit,
  type AccessParts,
} from "@/lib/access/draft"
import { MAX_GROUPS } from "@/lib/access/group-draft"
import {
  actStops,
  isNamed,
  kindChoice,
  saidParts,
  seeStops,
  sentenceOf,
  shortSentence,
  stopOf,
  type Filled,
  type ShownPair,
} from "@/lib/access/sentence"

const LABELS: Readonly<Record<RuleBlank, string>> = {
  party: "Who gets it",
  see: "How much",
  area: "Which area",
  topic: "About what",
  who: "From whom",
  hide: "What is hidden",
  act: "What it may do",
  when: "When eido asks it",
}

const ITEM = "min-h-11"

/**
 * A blank in the running text: a solid line under what is filled in, a dashed one under "any".
 * Under a finger the lines stand further apart, so each blank is 44 px high and none overlap.
 */
const blankClass = (empty: boolean) =>
  cn(
    "inline rounded-md px-0.5 py-1.5 text-left font-medium underline decoration-2 underline-offset-4 outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 aria-expanded:bg-muted pointer-coarse:py-3",
    empty
      ? "text-muted-foreground decoration-muted-foreground/60 decoration-dashed"
      : "decoration-primary/40"
  )

type BlankProps = { blank: RuleBlank; text: string; empty: boolean }

const triggerProps = ({ blank, text, empty }: BlankProps) => ({
  "data-blank": blank,
  "data-empty": empty,
  "aria-label": `${LABELS[blank]}: ${text}`,
  className: blankClass(empty),
})

type Choice = { value: string; text: string; disabled?: boolean }

/** One of a few. */
function ChoiceBlank({
  value,
  choices,
  why,
  onPick,
  ...blank
}: BlankProps & {
  value: string
  choices: readonly Choice[]
  /** Why some of them are off. */
  why?: string
  onPick: (value: string) => void
}) {
  const id = React.useId()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger {...triggerProps(blank)}>
        {blank.text}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-auto max-w-(--available-width) min-w-52">
        <DropdownMenuRadioGroup
          aria-label={LABELS[blank.blank]}
          aria-describedby={why === undefined ? undefined : id}
          value={value}
          onValueChange={(next: unknown) => {
            if (typeof next === "string" && next !== value) onPick(next)
          }}
        >
          {choices.map((choice) => (
            <DropdownMenuRadioItem
              key={choice.value}
              value={choice.value}
              disabled={choice.disabled === true}
              closeOnClick
              className={ITEM}
            >
              {choice.text}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {why === undefined ? null : (
          <p
            id={id}
            className="max-w-64 px-3 py-2 text-sm text-muted-foreground"
          >
            {why}
          </p>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const ANY = "any"
const EVERY = "every"
const ADD = "add"

type Named = { id: string; label: string; note?: string; disabled?: boolean }
type NamedGroup = { id: string; title?: string; items: Named[] }

/** One of many, with a search. A name that is not there yet can be added as it was typed. */
function NamedBlank({
  value,
  groups,
  onPick,
  onAdd,
  ...blank
}: BlankProps & {
  value: string
  groups: readonly NamedGroup[]
  onPick: (id: string | undefined) => void
  onAdd: (name: string) => void
}) {
  const [query, setQuery] = React.useState("")
  const typed = query.trim()
  const all = groups.flatMap((group) => group.items)
  const known = all.some(
    (item) => item.label.toLowerCase() === typed.toLowerCase()
  )
  // Its label holds what was typed, so the search never leaves it out.
  const shown =
    typed === "" || known
      ? groups
      : groups.map((group) =>
          group.id === ADD
            ? { ...group, items: [{ id: ADD, label: `Add “${typed}”` }] }
            : group
        )
  return (
    <Combobox<Named>
      items={shown}
      inputValue={query}
      onInputValueChange={setQuery}
      onOpenChange={(open) => {
        if (open) setQuery("")
      }}
      value={all.find((item) => item.id === value) ?? null}
      isItemEqualToValue={(a, b) => a.id === b.id}
      autoHighlight
      onValueChange={(item) => {
        if (item === null || item.id === value) return
        if (item.id === ADD) onAdd(typed)
        else onPick(item.id === ANY ? undefined : item.id)
      }}
    >
      <ComboboxTrigger {...triggerProps(blank)}>{blank.text}</ComboboxTrigger>
      <ComboboxContent aria-label={LABELS[blank.blank]}>
        <ComboboxInput
          aria-label={`Find: ${LABELS[blank.blank].toLowerCase()}`}
          placeholder="Find"
          className="h-11"
        />
        <ComboboxEmpty>No match</ComboboxEmpty>
        <ComboboxList>
          {(group: NamedGroup) => (
            <ComboboxGroup key={group.id} items={group.items}>
              {group.title === undefined ? null : (
                <ComboboxLabel>{group.title}</ComboboxLabel>
              )}
              <ComboboxCollection>
                {(item: Named) => (
                  <ComboboxItem
                    key={item.id}
                    value={item}
                    disabled={item.disabled === true}
                    className={ITEM}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {item.label}
                    </span>
                    {item.note === undefined ? null : (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {item.note}
                      </span>
                    )}
                  </ComboboxItem>
                )}
              </ComboboxCollection>
            </ComboboxGroup>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  )
}

/** Whether eido knows who an item is from in any of the areas the rule is about. */
const canCount = (
  group: Pick<GateAccessGroup, "kind" | "match">,
  { area, topic }: AccessParts
): boolean =>
  possibleAreas(group).some(
    (one) =>
      (area === undefined || area === one) &&
      (topic === undefined || groupAreas(topic).includes(one))
  )

const named = (group: GateAccessGroup): Named => ({
  id: group.id,
  label: group.name,
})

const filledIn = (groups: readonly NamedGroup[]) =>
  groups.filter((group) => group.items.length > 0)

function topicChoices(rules: GateAccessRules, parts: AccessParts) {
  return filledIn([
    { id: ANY, items: [{ id: ANY, label: "any topic" }] },
    {
      id: "topics",
      title: "Topics",
      items: rules.groups
        .filter((group) => group.kind === "topic")
        .map((group) =>
          // Picking it has it looked for there, so none is a dead end.
          parts.area !== undefined && !group.areas.includes(parts.area)
            ? { ...named(group), note: `Adds ${AREA_WORDS[parts.area]}` }
            : named(group)
        ),
    },
    { id: ADD, items: [{ id: ADD, label: "Add a topic…" }] },
  ])
}

/** The kinds of sender first: one rule for them does what many for names would. */
function senderChoices(rules: GateAccessRules, parts: AccessParts) {
  const of = (kind: GateAccessGroup["kind"]) =>
    rules.groups
      .filter((group) => group.kind === kind && canCount(group, parts))
      .map(named)
  const kinds = SENDER_KINDS.filter((kind) =>
    canCount({ kind: "sender", match: [kind.id] }, parts)
  ).map((kind): Named => {
    const group = rules.groups.find(
      (one) => one.kind === "sender" && one.match.includes(kind.id)
    )
    if (group === undefined && rules.groups.length >= MAX_GROUPS)
      return {
        id: kindChoice(kind.id),
        label: kind.name,
        note: "No room",
        disabled: true,
      }
    const known =
      group === undefined
        ? { id: kindChoice(kind.id), label: kind.name }
        : named(group)
    return kind.opens ? known : { ...known, note: "Only takes away" }
  })
  return filledIn([
    { id: ANY, items: [{ id: ANY, label: "anyone" }] },
    { id: "kinds", title: "Kinds of sender", items: kinds },
    { id: "companies", title: "Companies", items: of("company") },
    { id: "people", title: "People", items: of("person") },
    {
      id: ADD,
      items: canCount({ kind: "person", match: [] }, parts)
        ? [{ id: ADD, label: "Add someone…" }]
        : [],
    },
  ])
}

/**
 * The rule on screen as one sentence, each blank of which can be changed in place. It is another
 * view of the line the graph draws and the dials set, so what it says always comes from the draft.
 */
export function AccessSentence({
  rules,
  at,
  parties,
  short = false,
  onFill,
  onAdd,
}: {
  rules: GateAccessRules
  at: ShownPair
  parties: readonly AccessParty[]
  /** In a card: without the blanks that say any. */
  short?: boolean
  onFill: (filled: Filled) => void
  /** Adds a topic or a sender that is not in the list, for this blank. */
  onAdd: (blank: "topic" | "who", name: string) => void
}) {
  const place = placeOf(rules, at.thing, at.area)
  const level = levelAt(rules, place, at.party)
  const { item, topic, who, area } = saidParts(rules, at)
  const whole = sentenceOf(rules, at)
  const parts = short ? shortSentence(whole, level.hide.length) : whole

  const blankOf = (props: BlankProps) => {
    switch (props.blank) {
      case "party":
        return (
          <ChoiceBlank
            {...props}
            value={at.party}
            choices={parties.map(({ id, name }) => ({ value: id, text: name }))}
            onPick={(party) => onFill({ blank: "party", party })}
          />
        )
      case "see": {
        const most = readLimit(rules, at, at.area)?.see ?? 100
        return (
          <ChoiceBlank
            {...props}
            value={String(stopOf(level.see))}
            choices={seeStops(place.area).map(({ see, text }) => ({
              value: String(see),
              text,
              disabled: stopOf(most) < see,
            }))}
            onPick={(see) =>
              onFill({ blank: "see", see: Math.min(Number(see), most) })
            }
          />
        )
      }
      case "area": {
        if (item !== undefined) return props.text
        const now = areasFor({ topic, who })
        const most = ACCESS_AREAS.filter((one) =>
          [topic, who].every(
            (group) => group === undefined || possibleAreas(group).includes(one)
          )
        )
        const grouped = topic !== undefined || who !== undefined
        return (
          <ChoiceBlank
            {...props}
            value={area ?? ANY}
            choices={[
              ...(grouped && now.length > 0
                ? [{ value: ANY, text: areasInWords(now) }]
                : []),
              // Everywhere it could be looked for, which turns the rest on.
              ...(topic !== undefined && now.length < most.length
                ? [{ value: EVERY, text: areasInWords(most) }]
                : []),
              ...most.map((one) => ({
                value: one,
                text: areasInWords([one]),
              })),
            ]}
            onPick={(value) =>
              onFill(
                value === EVERY
                  ? { blank: "area", lookIn: most }
                  : {
                      blank: "area",
                      area: most.find((one) => one === value),
                    }
              )
            }
          />
        )
      }
      case "topic":
        return (
          <NamedBlank
            {...props}
            value={topic?.id ?? ANY}
            groups={topicChoices(rules, { area, who })}
            onPick={(id) => onFill({ blank: "topic", id })}
            onAdd={(name) => onAdd("topic", name)}
          />
        )
      case "who":
        return (
          <NamedBlank
            {...props}
            value={who?.id ?? ANY}
            groups={senderChoices(rules, { area, topic })}
            onPick={(id) => onFill({ blank: "who", id })}
            onAdd={(name) => onAdd("who", name)}
          />
        )
      case "hide": {
        const always = readLimit(rules, at, at.area)?.hide ?? []
        return (
          <DropdownMenu>
            <DropdownMenuTrigger {...triggerProps(props)}>
              {props.text}
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-auto max-w-(--available-width) min-w-52">
              {ACCESS_HIDES.map((kind) => (
                <DropdownMenuCheckboxItem
                  key={kind}
                  checked={level.hide.includes(kind)}
                  disabled={always.includes(kind)}
                  onCheckedChange={(on) =>
                    onFill({
                      blank: "hide",
                      hide: on
                        ? [...level.hide, kind]
                        : level.hide.filter((one) => one !== kind),
                    })
                  }
                  className={ITEM}
                >
                  {HIDE_WORDS[kind]}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )
      }
      case "act": {
        const most = actLimit(rules, at, at.area)
        const stops = actStops(at.party, place.area, isNamed({ who }))
        return (
          <ChoiceBlank
            {...props}
            value={String(level.act)}
            choices={stops.map(({ act, text }) => ({
              value: String(act),
              text,
              disabled: act > most,
            }))}
            onPick={(value) => {
              const stop = stops.find(({ act }) => String(act) === value)
              if (stop !== undefined) onFill({ blank: "act", act: stop.act })
            }}
          />
        )
      }
      case "when": {
        const { choices, why } = whenLimit(rules, at, at.area)
        return (
          <ChoiceBlank
            {...props}
            value={level.when ?? "fails"}
            choices={ACCESS_WHENS.map((when) => ({
              value: when,
              text: WHEN_WORDS[when],
              disabled: !choices.includes(when),
            }))}
            {...(why === undefined ? {} : { why })}
            onPick={(value) => {
              const when = ACCESS_WHENS.find((one) => one === value)
              if (when !== undefined) onFill({ blank: "when", when })
            }}
          />
        )
      }
    }
  }

  return (
    <p
      data-sentence
      tabIndex={-1}
      className="text-base leading-8 text-pretty outline-none pointer-coarse:leading-11"
    >
      {parts.map((part, index) =>
        "blank" in part ? (
          <React.Fragment key={part.blank}>
            {blankOf({
              blank: part.blank,
              text: part.text,
              empty: part.empty === true,
            })}
          </React.Fragment>
        ) : (
          <React.Fragment key={`text ${String(index)}`}>
            {part.text}
          </React.Fragment>
        )
      )}
    </p>
  )
}
