"use client"

import * as React from "react"

import {
  ACCESS_HIDES,
  AREA_WORDS,
  HIDE_WORDS,
  SENDER_KINDS,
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
  type AccessParts,
} from "@/lib/access/draft"
import { MAX_GROUPS } from "@/lib/access/group-draft"
import {
  ACT_STOPS,
  AREA_STOPS,
  kindChoice,
  saidParts,
  SEE_STOPS,
  sentenceOf,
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
}

const ITEM = "min-h-11"

/** A blank in the running text: a solid line under what is filled in, a dashed one under "any". */
const blankClass = (empty: boolean) =>
  cn(
    "inline rounded-md px-0.5 py-1.5 text-left font-medium underline decoration-2 underline-offset-4 outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 aria-expanded:bg-muted",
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
  onPick,
  ...blank
}: BlankProps & {
  value: string
  choices: readonly Choice[]
  onPick: (value: string) => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger {...triggerProps(blank)}>
        {blank.text}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-auto max-w-(--available-width) min-w-52">
        <DropdownMenuRadioGroup
          aria-label={LABELS[blank.blank]}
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
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const ANY = "any"
const ADD = "add"

type Named = { id: string; label: string; note?: string; disabled?: boolean }
type NamedGroup = { id: string; title?: string; items: Named[] }

/** One of many, with a search. */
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
  onAdd: () => void
}) {
  const all = groups.flatMap((group) => group.items)
  return (
    <Combobox<Named>
      items={groups}
      value={all.find((item) => item.id === value) ?? null}
      isItemEqualToValue={(a, b) => a.id === b.id}
      autoHighlight
      onValueChange={(item) => {
        if (item === null || item.id === value) return
        if (item.id === ADD) onAdd()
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

/** Why a group cannot fill the blank as the others stand, or undefined when it can. */
function unusable(parts: AccessParts): string | undefined {
  if (areasFor(parts).length > 0) return undefined
  return parts.area === undefined
    ? "Never together"
    : `Not in ${AREA_WORDS[parts.area]}`
}

const named = (group: GateAccessGroup, parts: AccessParts): Named => {
  const why = unusable(parts)
  return {
    id: group.id,
    label: group.name,
    ...(why === undefined ? {} : { note: why, disabled: true }),
  }
}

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
        .map((group) => named(group, { ...parts, topic: group })),
    },
    { id: ADD, items: [{ id: ADD, label: "Add a topic…" }] },
  ])
}

/** The kinds of sender first: one rule for them does what many for names would. */
function senderChoices(rules: GateAccessRules, parts: AccessParts) {
  const of = (kind: GateAccessGroup["kind"]) =>
    rules.groups
      .filter((group) => group.kind === kind)
      .map((group) => named(group, { ...parts, who: group }))
  const kinds = SENDER_KINDS.map((kind): Named => {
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
        : named(group, { ...parts, who: group })
    return kind.opens || known.note !== undefined
      ? known
      : { ...known, note: "Only takes away" }
  })
  return filledIn([
    { id: ANY, items: [{ id: ANY, label: "anyone" }] },
    { id: "kinds", title: "Kinds of sender", items: kinds },
    { id: "companies", title: "Companies", items: of("company") },
    { id: "people", title: "People", items: of("person") },
    { id: ADD, items: [{ id: ADD, label: "Add someone…" }] },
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
  onFill,
  onAdd,
}: {
  rules: GateAccessRules
  at: ShownPair
  parties: readonly AccessParty[]
  onFill: (filled: Filled) => void
  /** Adds a topic or a sender that is not in the list, for this blank. */
  onAdd: (blank: "topic" | "who") => void
}) {
  const place = placeOf(rules, at.thing, at.area)
  const level = levelAt(rules, place, at.party)
  const { item, topic, who, area } = saidParts(rules, at)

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
            choices={SEE_STOPS.map(({ see, text }) => ({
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
        const inAreas = areasFor({ topic, who })
        return (
          <ChoiceBlank
            {...props}
            value={props.empty ? ANY : (area ?? place.area)}
            choices={[
              ...(topic === undefined && who === undefined
                ? []
                : [{ value: ANY, text: "anything" }]),
              ...AREA_STOPS.map((stop) => ({
                value: stop.area,
                text: stop.text,
                disabled: !inAreas.includes(stop.area),
              })),
            ]}
            onPick={(value) =>
              onFill({
                blank: "area",
                area: AREA_STOPS.find((stop) => stop.area === value)?.area,
              })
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
            onAdd={() => onAdd("topic")}
          />
        )
      case "who":
        return (
          <NamedBlank
            {...props}
            value={who?.id ?? ANY}
            groups={senderChoices(rules, { area, topic })}
            onPick={(id) => onFill({ blank: "who", id })}
            onAdd={() => onAdd("who")}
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
        return (
          <ChoiceBlank
            {...props}
            value={String(level.act)}
            choices={ACT_STOPS.map(({ act, text }) => ({
              value: String(act),
              text,
              disabled: act > most,
            }))}
            onPick={(value) => {
              const stop = ACT_STOPS.find(({ act }) => String(act) === value)
              if (stop !== undefined) onFill({ blank: "act", act: stop.act })
            }}
          />
        )
      }
    }
  }

  return (
    <p data-sentence className="text-base leading-8 text-pretty">
      {sentenceOf(rules, at).map((part, index) =>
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
