"use client"

import * as React from "react"
import { EyeOff } from "lucide-react"

import {
  ACCESS_HIDES,
  ACCESS_WHENS,
  actShort,
  actWords,
  HIDE_WORDS,
  hideInWords,
  isModelParty,
  LEAST_TO_ASK,
  seeInWords,
  seeWords,
  WHEN_WORDS,
  type AccessAct,
  type AccessParty,
  type GateAccessRules,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Slider } from "@eido/ui/components/slider"
import {
  ChoiceItems,
  MenuRow,
  TickItems,
} from "@/components/access/access-menu"
import { InfoTip } from "@/components/info-tip"
import {
  actLimit,
  levelAt,
  lineOf,
  partsOf,
  placeOf,
  readLimit,
  resetPart,
  setAct,
  setReading,
  setWhen,
  sourceWords,
  whenLimit,
  type AccessPair,
} from "@/lib/access/draft"
import {
  isNamed,
  LAST_STOP,
  moveTo,
  stopIndex,
  type ShownPair,
} from "@/lib/access/sentence"

/**
 * Puts edited rules in the draft. Edits with the same `hold` are one step to undo. `pair` is the
 * rule it is about, when that is not the one on screen.
 */
export type EditRules = (
  rules: GateAccessRules,
  hold?: string,
  pair?: AccessPair
) => void

/** A choice as a chip, solid when it is on. */
export const CHIP =
  "min-h-11 px-3.5 font-normal text-muted-foreground aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"

const ACTS = [0, 1, 2] as const satisfies readonly AccessAct[]

const capital = (words: string): string =>
  words.charAt(0).toUpperCase() + words.slice(1)

/** How much gets through, as the bar of the cell made large enough to set by hand. */
function Gets({
  draft,
  selection,
  onEdit,
  onRelease,
}: {
  draft: GateAccessRules
  selection: ShownPair
  onEdit: EditRules
  onRelease: () => void
}) {
  const id = React.useId()
  /** The rules a drag began at. */
  const from = React.useRef<GateAccessRules | null>(null)
  const { area } = placeOf(draft, selection.thing, selection.area)
  const { see, readFrom } = levelAt(
    draft,
    placeOf(draft, selection.thing, selection.area),
    selection.party
  )
  const source = sourceWords(draft, readFrom, selection.thing)
  const own = lineOf(draft, selection)?.see !== undefined
  // A kind of sender anyone can be never gets more than there is without its rule.
  const most = readLimit(draft, selection, selection.area)?.see ?? 100
  return (
    <div className="border-b pb-2">
      <div className="flex min-h-11 items-center gap-3 text-sm">
        <span id={id} className="w-22 shrink-0 text-muted-foreground">
          Gets
        </span>
        <span aria-hidden data-gets className="min-w-0 flex-1 font-medium">
          {seeWords(see, area)}
        </span>
        {source === null ? null : (
          <span className="text-xs text-muted-foreground">{source}</span>
        )}
        {own ? (
          <Button
            variant="ghost"
            size="sm"
            className="-mr-2 min-h-11"
            aria-label={
              isModelParty(selection.party)
                ? "Reset what it gets, hides and when it’s asked"
                : "Reset what it gets and hides"
            }
            onClick={() => onEdit(resetPart(draft, selection, "reading"))}
          >
            Reset
          </Button>
        ) : null}
      </div>
      <Slider
        aria-labelledby={id}
        valueText={seeWords(see, area)}
        min={0}
        max={LAST_STOP}
        value={stopIndex(see)}
        onValueChange={(to) => {
          from.current ??= draft
          onEdit(moveTo(from.current, selection, to), "gets")
        }}
        onValueCommitted={() => {
          from.current = null
          onRelease()
        }}
      />
      <div
        aria-hidden
        className="flex justify-between text-xs text-muted-foreground"
      >
        <span>Nothing</span>
        <span>
          {most === 100 ? "Every word" : `At most ${seeInWords(most, area)}`}
        </span>
      </div>
    </div>
  )
}

/**
 * How much one party gets of one thing, what is hidden from it, and what it may do: a line each, so
 * that what is set now is all there is to read. A model eido can ask does nothing by itself, so for
 * one it is when it is asked.
 */
export function AccessControls({
  draft,
  selection,
  party,
  onEdit,
  onRelease,
}: {
  draft: GateAccessRules
  selection: ShownPair
  party: AccessParty
  onEdit: EditRules
  /** The bar was let go, so the next move is a new step to undo. */
  onRelease: () => void
}) {
  const place = placeOf(draft, selection.thing, selection.area)
  const level = levelAt(draft, place, party.id)
  const line = lineOf(draft, selection)
  const topAct = actLimit(draft, selection, selection.area)
  // A kind of sender anyone can be only takes away, so it ends at what there is without it.
  const limit = readLimit(draft, selection, selection.area)
  const { choices: whens, why } = whenLimit(draft, selection, selection.area)
  const askable = level.see >= LEAST_TO_ASK
  const when = level.when ?? "fails"
  const named = isNamed(partsOf(draft, selection.thing) ?? {})
  return (
    <div className="flex flex-col">
      {party.reads ? (
        <Gets
          draft={draft}
          selection={selection}
          onEdit={onEdit}
          onRelease={onRelease}
        />
      ) : null}
      {/* Where nothing gets through there is nothing to hide. */}
      {!party.reads || level.see === 0 ? null : (
        <MenuRow
          label="Hides"
          value={
            level.hide.length === 0
              ? "Nothing"
              : capital(hideInWords(level.hide))
          }
          {...(level.hide.length === 0
            ? {}
            : {
                icon: <EyeOff aria-hidden className="mt-0.5 size-4 shrink-0" />,
              })}
          tip={
            <InfoTip label="About what is hidden">
              {place.area === "calendar" || place.area === "todos"
                ? "eido finds names by how they are written, so some in titles can still show. In the calendar and to-dos, sensitive subjects go by a fixed list of words."
                : "eido finds names by how they are written, so some in titles can still show."}
            </InfoTip>
          }
        >
          <TickItems
            options={ACCESS_HIDES.map((kind) => ({
              value: kind,
              text: HIDE_WORDS[kind],
            }))}
            picked={level.hide}
            locked={limit?.hide ?? []}
            onChange={(hide) =>
              onEdit(
                setReading(
                  draft,
                  selection,
                  { see: level.see, hide },
                  selection.area
                )
              )
            }
          />
        </MenuRow>
      )}
      {isModelParty(party.id) ? (
        <MenuRow
          label="Asked"
          value={askable ? WHEN_WORDS[when] : "Never"}
          note={
            askable ? null : "To answer, it has to get at least who and when."
          }
          disabled={!askable}
          tip={
            <InfoTip label={`When eido asks ${party.name}`}>
              Only to answer a question of yours, never in the background. It
              reads for that one question and can’t change anything.
            </InfoTip>
          }
        >
          <ChoiceItems
            label="Asked"
            value={when}
            choices={ACCESS_WHENS.map((one) => ({
              value: one,
              text: WHEN_WORDS[one],
              disabled: !whens.includes(one),
            }))}
            {...(why === undefined ? {} : { why })}
            onPick={(value) => {
              const next = ACCESS_WHENS.find((one) => one === value)
              if (next !== undefined)
                onEdit(setWhen(draft, selection, next, selection.area))
            }}
          />
        </MenuRow>
      ) : topAct === 0 && line?.act === undefined ? (
        <p className="py-3 text-sm text-muted-foreground">
          {party.name} can’t change anything here.
        </p>
      ) : (
        <MenuRow
          label="May change"
          value={actShort(level.act)}
          note={[
            // Which ones run unasked is what the owner has to know of it.
            level.act === 2
              ? `${actWords(party.id, place.area, level.act, named)}.`
              : "",
            sourceWords(draft, level.actFrom, selection.thing) ?? "",
          ]
            .filter((part) => part !== "")
            .join(" ")}
          {...(line?.act === undefined
            ? {}
            : {
                reset: {
                  text: "Reset what it may change",
                  run: () => onEdit(resetPart(draft, selection, "act")),
                },
              })}
        >
          <ChoiceItems
            label="May change"
            value={String(level.act)}
            choices={ACTS.filter((to) => to <= Math.max(topAct, level.act)).map(
              (to) => ({ value: String(to), text: actShort(to) })
            )}
            onPick={(value) => {
              const to = ACTS.find((one) => String(one) === value)
              if (to !== undefined)
                onEdit(setAct(draft, selection, to, selection.area))
            }}
          />
        </MenuRow>
      )}
    </div>
  )
}
