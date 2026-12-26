"use client"

import * as React from "react"

import {
  ACCESS_HIDES,
  ACCESS_WHENS,
  actShort,
  actWords,
  HIDE_WORDS,
  isModelParty,
  LEAST_TO_ASK,
  seeWords,
  WHEN_WORDS,
  type AccessAct,
  type AccessParty,
  type GateAccessRules,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Slider } from "@eido/ui/components/slider"
import { Toggle } from "@eido/ui/components/toggle"
import { cn } from "@eido/ui/lib/utils"
import type { AccessSelection } from "@/components/access/access-graph"
import { InfoTip } from "@/components/info-tip"
import {
  actLimit,
  levelAt,
  lineOf,
  partsOf,
  placeOf,
  readLimit,
  resetPart,
  sameLevel,
  setAct,
  setReading,
  setWhen,
  sourceWords,
  whenLimit,
  type AccessPair,
} from "@/lib/access/draft"
import { isNamed } from "@/lib/access/sentence"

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

function isAct(value: number): value is AccessAct {
  return value === 0 || value === 1 || value === 2
}

/** Where a setting comes from when that is not the main dial, and the way back to it when it was set here. */
function Source({
  words,
  own,
  label,
  onReset,
}: {
  /** Null when it is as the main dial says. */
  words: string | null
  own: boolean
  label: string
  onReset: () => void
}) {
  if (words === null) return <div aria-hidden className="h-3" />
  return (
    <div className="flex min-h-11 items-center justify-between gap-2 text-xs text-muted-foreground">
      <span>{words}</span>
      {own ? (
        <Button
          variant="ghost"
          size="sm"
          className="min-h-11"
          aria-label={`Reset ${label}`}
          onClick={onReset}
        >
          Reset
        </Button>
      ) : null}
    </div>
  )
}

/**
 * How much one party gets of one thing, what is hidden from it, and what it may do. A model eido can
 * ask does nothing by itself, so for one it is when it is asked.
 */
export function AccessControls({
  saved,
  draft,
  selection,
  party,
  onEdit,
  onRelease,
}: {
  saved: GateAccessRules
  draft: GateAccessRules
  selection: AccessSelection
  party: AccessParty
  onEdit: EditRules
  /** The slider was let go, so the next move is a new step to undo. */
  onRelease: () => void
}) {
  const id = React.useId()
  const place = placeOf(draft, selection.thing, selection.area)
  const level = levelAt(draft, place, party.id)
  const changed = !sameLevel(level, levelAt(saved, place, party.id))
  const line = lineOf(draft, selection)
  const most = actLimit(draft, selection, selection.area)
  // A kind of sender anyone can be only takes away, so its scale ends at what there is without it.
  const limit = readLimit(draft, selection, selection.area)
  const { choices: whens, why } = whenLimit(draft, selection, selection.area)
  const askable = level.see >= LEAST_TO_ASK
  const act = actWords(
    party.id,
    place.area,
    level.act,
    isNamed(partsOf(draft, selection.thing) ?? {})
  )
  const value = cn("text-right font-medium", changed && "text-wait")
  return (
    <div className="flex flex-col gap-1">
      {party.reads ? (
        <>
          <div role="group" aria-labelledby={`${id}-gets`}>
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span id={`${id}-gets`}>Gets</span>
              <span className={value}>{seeWords(level.see, place.area)}</span>
            </div>
            <Slider
              aria-labelledby={`${id}-gets`}
              valueText={seeWords(level.see, place.area)}
              max={Math.max(limit?.see ?? 100, 1)}
              disabled={limit?.see === 0}
              value={level.see}
              onValueChange={(see) =>
                onEdit(
                  setReading(
                    draft,
                    selection,
                    { see, hide: level.hide },
                    selection.area
                  ),
                  `see ${selection.thing} ${selection.party}`
                )
              }
              onValueCommitted={onRelease}
            />
            <Source
              words={sourceWords(draft, level.readFrom, selection.thing)}
              own={line?.see !== undefined}
              label="what it gets"
              onReset={() => onEdit(resetPart(draft, selection, "reading"))}
            />
          </div>
          {/* Where nothing gets through there is nothing to hide. */}
          {level.see === 0 ? null : (
            <div
              role="group"
              aria-labelledby={`${id}-hides`}
              className="flex flex-col gap-2 pb-3"
            >
              <span className="flex items-center gap-1 text-sm">
                <span id={`${id}-hides`}>Hides</span>
                {place.area === "calendar" || place.area === "todos" ? (
                  <InfoTip label="About sensitive subjects here">
                    In the calendar and to-dos, sensitive subjects go by a fixed
                    list of words.
                  </InfoTip>
                ) : null}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {ACCESS_HIDES.map((kind) => {
                  const hidden = level.hide.includes(kind)
                  const chip = (
                    <Toggle
                      key={kind}
                      variant="outline"
                      pressed={hidden}
                      disabled={limit?.hide.includes(kind) === true}
                      onPressedChange={() =>
                        onEdit(
                          setReading(
                            draft,
                            selection,
                            {
                              see: level.see,
                              hide: hidden
                                ? level.hide.filter((one) => one !== kind)
                                : [...level.hide, kind],
                            },
                            selection.area
                          )
                        )
                      }
                      className={CHIP}
                    >
                      {HIDE_WORDS[kind]}
                    </Toggle>
                  )
                  return kind === "people" ? (
                    <span key={kind} className="flex items-center gap-1">
                      {chip}
                      <InfoTip label="About names">
                        eido finds names by how they are written, so some in
                        titles can still show.
                      </InfoTip>
                    </span>
                  ) : (
                    chip
                  )
                })}
              </div>
            </div>
          )}
        </>
      ) : null}
      {isModelParty(party.id) ? (
        <div
          role="group"
          aria-labelledby={`${id}-when`}
          aria-describedby={
            askable && why === undefined ? undefined : `${id}-why`
          }
          className="flex flex-col gap-2"
        >
          <div className="flex items-center gap-1 text-sm">
            <span id={`${id}-when`}>Asked</span>
            <InfoTip label={`When eido asks ${party.name}`}>
              Only to answer a question of yours, never in the background. It
              reads for that one question and can’t change anything.
            </InfoTip>
          </div>
          {askable && why === undefined ? null : (
            <p id={`${id}-why`} className="text-sm text-muted-foreground">
              {askable
                ? why
                : "Not asked. To answer, it has to get at least who and when."}
            </p>
          )}
          <div className="flex flex-col items-start gap-1.5">
            {ACCESS_WHENS.map((when) => (
              <Toggle
                key={when}
                variant="outline"
                pressed={askable && (level.when ?? "fails") === when}
                disabled={!askable || !whens.includes(when)}
                onPressedChange={() =>
                  onEdit(setWhen(draft, selection, when, selection.area))
                }
                className={cn(
                  CHIP,
                  "h-auto max-w-full py-2 text-left whitespace-normal"
                )}
              >
                {WHEN_WORDS[when]}
              </Toggle>
            ))}
          </div>
        </div>
      ) : most === 0 && line?.act === undefined ? (
        <p className="text-sm text-muted-foreground">
          {party.name} can’t change anything here.
        </p>
      ) : (
        <div role="group" aria-labelledby={`${id}-act`}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span id={`${id}-act`} className="shrink-0">
              May change
            </span>
            <span className={value}>{actShort(level.act)}</span>
          </div>
          <Slider
            aria-labelledby={`${id}-act`}
            valueText={act}
            min={0}
            max={Math.max(most, 1)}
            value={level.act}
            disabled={most === 0}
            onValueChange={(to) => {
              if (isAct(to))
                onEdit(
                  setAct(draft, selection, to, selection.area),
                  `act ${selection.thing} ${selection.party}`
                )
            }}
            onValueCommitted={onRelease}
          />
          <Source
            words={sourceWords(draft, level.actFrom, selection.thing)}
            own={line?.act !== undefined}
            label="what it may do"
            onReset={() => onEdit(resetPart(draft, selection, "act"))}
          />
        </div>
      )}
    </div>
  )
}
