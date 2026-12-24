"use client"

import * as React from "react"

import { ACCESS_DIAL, dialName, type GateAccessRules } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Slider } from "@eido/ui/components/slider"
import { cn } from "@eido/ui/lib/utils"
import type { EditRules } from "@/components/access/access-controls"
import {
  beyondDial,
  DIAL_MOST,
  nameOf,
  type AccessPair,
} from "@/lib/access/draft"

const NAMED = 3

/** The main dial: where everything starts, and the lines that let more through than it does. */
export function AccessDial({
  saved,
  draft,
  onEdit,
  onRelease,
  onSelect,
}: {
  saved: GateAccessRules
  draft: GateAccessRules
  onEdit: EditRules
  onRelease: () => void
  onSelect: (pair: AccessPair) => void
}) {
  const id = React.useId()
  const tick = ACCESS_DIAL[draft.dial]
  const turn = (dial: number, hold?: string) => onEdit({ ...draft, dial }, hold)
  const beyond = beyondDial(draft)
  return (
    <section
      aria-labelledby={id}
      className="grid items-center gap-x-8 gap-y-1 border-y px-4 py-3.5 @2xl/access:grid-cols-[minmax(13rem,20rem)_minmax(0,1fr)] @2xl/access:px-6"
    >
      <div>
        <h2 id={id} className="sr-only">
          Main dial
        </h2>
        <p
          className={cn(
            "text-lg leading-tight font-semibold tracking-tight",
            draft.dial !== saved.dial && "text-confirm-foreground"
          )}
        >
          {dialName(draft.dial)}
        </p>
        <p className="text-sm text-muted-foreground">{tick?.says}</p>
      </div>
      <div>
        <Slider
          aria-labelledby={id}
          valueText={`${dialName(draft.dial)}. ${tick?.says ?? ""}`}
          min={0}
          max={DIAL_MOST}
          value={draft.dial}
          onValueChange={(dial) => turn(dial, "dial")}
          onValueCommitted={onRelease}
        />
        {/* The slider says all of this to a screen reader and is worked by the arrow keys. */}
        <div aria-hidden className="hidden justify-between @2xl/access:flex">
          {ACCESS_DIAL.map((stop, dial) => (
            <button
              key={stop.name}
              type="button"
              tabIndex={-1}
              onClick={() => turn(dial)}
              className={cn(
                "min-h-8 text-xs text-muted-foreground",
                dial === draft.dial && "font-semibold text-foreground"
              )}
            >
              {stop.name}
            </button>
          ))}
        </div>
      </div>
      {beyond.length === 0 ? null : (
        <p className="flex flex-wrap items-center gap-x-1 text-sm text-muted-foreground @2xl/access:col-span-2">
          {beyond.length === 1
            ? "One exception goes further than the dial:"
            : `${String(beyond.length)} exceptions go further than the dial:`}
          {beyond.slice(0, NAMED).map((pair) => (
            <Button
              key={`${pair.thing} ${pair.party}`}
              variant="link"
              size="sm"
              className="min-h-11 px-1.5"
              onClick={() => onSelect(pair)}
            >
              {nameOf(draft, pair.thing)}
            </Button>
          ))}
          {beyond.length > NAMED
            ? `and ${String(beyond.length - NAMED)} more`
            : null}
        </p>
      )}
    </section>
  )
}
