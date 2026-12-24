"use client"

import * as React from "react"

import type { GateAccessRules } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Slider } from "@eido/ui/components/slider"
import { cn } from "@eido/ui/lib/utils"
import type { EditRules } from "@/components/access/access-controls"
import { beyondDial, dialOf, nameOf, type AccessPair } from "@/lib/access/draft"

const NAMED = 3

/** The main dial: where everything starts, and the lines that let more through than it does. */
export function AccessDial({
  saved,
  draft,
  compact = false,
  onEdit,
  onRelease,
  onSelect,
}: {
  saved: GateAccessRules
  draft: GateAccessRules
  /** In a card: where it stands and the slider, and nothing else. */
  compact?: boolean
  onEdit: EditRules
  onRelease: () => void
  onSelect: (pair: AccessPair) => void
}) {
  const id = React.useId()
  const dial = dialOf(draft)
  const tick = dial[draft.dial]
  const name = tick?.name ?? ""
  const turn = (to: number, hold?: string) =>
    onEdit({ ...draft, dial: to }, hold)
  const beyond = React.useMemo(() => beyondDial(draft), [draft])
  return (
    <section
      aria-labelledby={id}
      className={cn(
        "grid items-center",
        compact
          ? "grid-cols-[6rem_minmax(0,1fr)] gap-x-3 border-b px-4 pb-1"
          : "gap-x-8 gap-y-1 border-y px-4 py-3.5 @2xl/access:grid-cols-[minmax(13rem,20rem)_minmax(0,1fr)] @2xl/access:px-6"
      )}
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
          {name}
        </p>
        {compact ? null : (
          <p className="text-sm text-muted-foreground">{tick?.says}</p>
        )}
      </div>
      <div>
        <Slider
          aria-labelledby={id}
          valueText={`${name}. ${tick?.says ?? ""}`}
          min={0}
          max={dial.length - 1}
          value={draft.dial}
          onValueChange={(to) => turn(to, "dial")}
          onValueCommitted={onRelease}
        />
        {/* The slider says all of this to a screen reader and is worked by the arrow keys. */}
        <div
          aria-hidden
          className={
            compact ? "hidden" : "hidden justify-between @2xl/access:flex"
          }
        >
          {dial.map((stop, at) => (
            <button
              key={stop.name}
              type="button"
              tabIndex={-1}
              onClick={() => turn(at)}
              className={cn(
                "min-h-8 text-xs text-muted-foreground",
                at === draft.dial && "font-semibold text-foreground"
              )}
            >
              {stop.name}
            </button>
          ))}
        </div>
      </div>
      {compact || beyond.length === 0 ? null : (
        <p className="flex flex-wrap items-center gap-x-1 text-sm text-muted-foreground @2xl/access:col-span-2">
          {beyond.length === 1
            ? "Open further than the dial:"
            : `${String(beyond.length)} open further than the dial:`}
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
