"use client"

import * as React from "react"

import type { GateAccessRules } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { Slider } from "@eido/ui/components/slider"
import { cn } from "@eido/ui/lib/utils"
import type { EditRules } from "@/components/access/access-controls"
import { ruleName } from "@/lib/access/changes"
import { besideDial, dialOf, type AccessPair } from "@/lib/access/draft"

const NAMED = 3

/** The rules that differ from the dial in one direction, each a way to it. */
function Beside({
  label,
  pairs,
  draft,
  onSelect,
  onMore,
}: {
  label: "less" | "more"
  pairs: readonly AccessPair[]
  draft: GateAccessRules
  onSelect: (pair: AccessPair) => void
  onMore: () => void
}) {
  if (pairs.length === 0) return null
  const more = pairs.length - NAMED
  return (
    <div className="flex flex-wrap items-center gap-x-1 text-sm text-muted-foreground @2xl/access:col-span-2">
      <span>
        Your {pairs.length === 1 ? "rule allows" : "rules allow"} {label}:
      </span>
      {pairs.slice(0, NAMED).map((pair) => {
        const name = ruleName(draft, pair, undefined, false)
        return (
          <Button
            key={`${pair.thing} ${pair.party}`}
            variant="link"
            size="sm"
            className="min-h-11 px-1.5"
            onClick={() => onSelect(pair)}
          >
            {name}
          </Button>
        )
      })}
      {more > 0 ? (
        <Button
          variant="link"
          size="sm"
          className="min-h-11 px-1.5"
          onClick={onMore}
        >
          and {more} more
        </Button>
      ) : null}
    </div>
  )
}

/** The main dial: where everything starts, and the rules that hold back or go further. */
export function AccessDial({
  saved,
  draft,
  compact = false,
  onEdit,
  onRelease,
  onSelect,
  onMore,
}: {
  saved: GateAccessRules
  draft: GateAccessRules
  /** In a card: where it stands as a list to pick from, how many rules differ and which hold back. */
  compact?: boolean
  onEdit: EditRules
  onRelease: () => void
  onSelect: (pair: AccessPair) => void
  /** Opens the list of every rule. */
  onMore: () => void
}) {
  const id = React.useId()
  const dial = dialOf(draft)
  const tick = dial[draft.dial]
  const name = tick?.name ?? ""
  const turn = (to: number, hold?: string) =>
    onEdit({ ...draft, dial: to }, hold)
  const { held, further } = React.useMemo(() => besideDial(draft), [draft])
  const beside = { draft, onSelect, onMore }
  if (compact) {
    const own = held.length + further.length
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 pb-3 text-sm">
        <label htmlFor={id}>Main dial</label>
        <NativeSelect
          id={id}
          className={cn(
            "[&_select]:h-11",
            draft.dial !== saved.dial && "text-wait"
          )}
          value={String(draft.dial)}
          onChange={({ target }) => turn(Number(target.value))}
        >
          {dial.map((stop, at) => (
            <NativeSelectOption key={stop.name} value={String(at)}>
              {stop.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        {own === 0 ? null : (
          <span className="text-muted-foreground">
            and {own === 1 ? "1 rule" : `${String(own)} rules`} of yours
          </span>
        )}
        {/* Without this a dial turned up reads as if everything opened with it. */}
        <Beside label="less" pairs={held} {...beside} />
      </div>
    )
  }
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
            draft.dial !== saved.dial && "text-wait"
          )}
        >
          {name}
        </p>
        <p className="text-sm text-muted-foreground">{tick?.says}</p>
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
        <div aria-hidden className="hidden justify-between @2xl/access:flex">
          {dial.map((stop, at) => (
            <button
              key={stop.name}
              type="button"
              tabIndex={-1}
              onClick={() => turn(at)}
              className={cn(
                "min-h-11 text-xs text-muted-foreground",
                at === draft.dial && "font-semibold text-foreground"
              )}
            >
              {stop.name}
            </button>
          ))}
        </div>
      </div>
      <Beside label="less" pairs={held} {...beside} />
      <Beside label="more" pairs={further} {...beside} />
    </section>
  )
}
