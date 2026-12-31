"use client"

import * as React from "react"

import { EyeOff } from "lucide-react"

import {
  ACCESS_HIDES,
  ACCESS_WHENS,
  actShort,
  actWords,
  HIDE_WORDS,
  isModelParty,
  LEAST_TO_ASK,
  seeZone,
  WHEN_WORDS,
  type AccessAct,
  type AccessParty,
  type GateAccessRules,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Toggle } from "@eido/ui/components/toggle"
import { cn } from "@eido/ui/lib/utils"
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
  setSee,
  setWhen,
  sourceWords,
  whenLimit,
  type AccessPair,
} from "@/lib/access/draft"
import {
  isNamed,
  seeStops,
  stopOf,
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

/** How long a summary is, by the stops it can stand at. */
const LENGTHS = [
  { see: 45, text: "Short" },
  { see: 65, text: "Medium" },
  { see: 85, text: "Most of it" },
] as const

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
  draft,
  selection,
  party,
  onEdit,
}: {
  draft: GateAccessRules
  selection: ShownPair
  party: AccessParty
  onEdit: EditRules
}) {
  const id = React.useId()
  const place = placeOf(draft, selection.thing, selection.area)
  const level = levelAt(draft, place, party.id)
  const line = lineOf(draft, selection)
  const topAct = actLimit(draft, selection, selection.area)
  // A kind of sender anyone can be only takes away, so it ends at what there is without it.
  const limit = readLimit(draft, selection, selection.area)
  const { choices: whens, why } = whenLimit(draft, selection, selection.area)
  const askable = level.see >= LEAST_TO_ASK
  const act = actWords(
    party.id,
    place.area,
    level.act,
    isNamed(partsOf(draft, selection.thing) ?? {})
  )
  const most = stopOf(limit?.see ?? 100)
  const get = (see: number) =>
    onEdit(
      setSee(draft, selection, Math.min(see, limit?.see ?? 100), selection.area)
    )
  // The lengths of a summary are a choice of their own, once it is one.
  const stops = seeStops(place.area).flatMap(({ see, text }) =>
    seeZone(see) !== "summary"
      ? [{ see, text: text.charAt(0).toUpperCase() + text.slice(1) }]
      : see === LENGTHS[0].see
        ? [{ see, text: "A summary" }]
        : []
  )
  const reads =
    seeZone(level.see) === "summary" ? LENGTHS[0].see : stopOf(level.see)
  return (
    <div className="flex flex-col gap-1">
      {party.reads ? (
        <>
          <div role="group" aria-labelledby={`${id}-gets`}>
            <div className="mb-2 text-sm" id={`${id}-gets`}>
              Gets
            </div>
            <div className="flex flex-wrap gap-1.5">
              {stops.map(({ see, text }) => (
                <Toggle
                  key={see}
                  variant="outline"
                  pressed={reads === see}
                  disabled={most < see}
                  onPressedChange={() => {
                    if (reads !== see) get(see)
                  }}
                  className={CHIP}
                >
                  {text}
                </Toggle>
              ))}
            </div>
          </div>
          {seeZone(level.see) === "summary" ? (
            <div
              role="group"
              aria-label="How long the summary is"
              className="mt-2 flex flex-wrap items-center gap-1.5"
            >
              <span aria-hidden className="pr-1.5 text-sm">
                How long
              </span>
              {LENGTHS.map(({ see, text }) => (
                <Toggle
                  key={see}
                  variant="outline"
                  pressed={stopOf(level.see) === see}
                  disabled={most < see}
                  onPressedChange={() => {
                    if (stopOf(level.see) !== see) get(see)
                  }}
                  className={CHIP}
                >
                  {text}
                </Toggle>
              ))}
            </div>
          ) : null}
          <Source
            words={sourceWords(draft, level.readFrom, selection.thing)}
            own={line?.see !== undefined}
            label="what it gets"
            onReset={() => onEdit(resetPart(draft, selection, "reading"))}
          />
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
                      {hidden ? <EyeOff aria-hidden /> : null}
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
      ) : topAct === 0 && line?.act === undefined ? (
        <p className="text-sm text-muted-foreground">
          {party.name} can’t change anything here.
        </p>
      ) : (
        <div role="group" aria-labelledby={`${id}-act`}>
          <div className="mb-2 text-sm" id={`${id}-act`}>
            May change
          </div>
          <div className="flex flex-wrap gap-1.5">
            {ACTS.filter((to) => to <= Math.max(topAct, level.act)).map(
              (to) => (
                <Toggle
                  key={to}
                  variant="outline"
                  pressed={level.act === to}
                  onPressedChange={() => {
                    if (level.act !== to)
                      onEdit(setAct(draft, selection, to, selection.area))
                  }}
                  className={CHIP}
                >
                  {actShort(to)}
                </Toggle>
              )
            )}
          </div>
          {level.act === 0 ? null : (
            <p className="mt-2 text-sm text-muted-foreground">{act}.</p>
          )}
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
