"use client"

import type { LucideIcon } from "lucide-react"

import type { AccessParty, GateAccessRules } from "@eido/schemas"
import { cn } from "@eido/ui/lib/utils"
import type { AccessSelection } from "@/components/access/access-graph"
import {
  levelAt,
  levelText,
  placeOf,
  sameLevel,
  type AccessPair,
} from "@/lib/access/draft"

const ROW =
  "flex min-h-11 w-full flex-wrap items-center justify-between gap-x-3 rounded-lg px-3 py-1.5 text-left text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 aria-pressed:bg-primary aria-pressed:text-primary-foreground"

/**
 * What stands in for the graph where text is too large for a drawing: who is asked about, then
 * everything they get, each with its level in words.
 */
export function AccessList({
  things,
  parties,
  selection,
  saved,
  draft,
  rest,
  onSelect,
  onMore,
}: {
  things: readonly { id: string; name: string; Icon: LucideIcon }[]
  parties: readonly AccessParty[]
  selection: AccessSelection
  saved: GateAccessRules
  draft: GateAccessRules
  /** How many more there are in the full list. */
  rest: number
  onSelect: (pick: Pick<AccessSelection, "thing" | "party" | "by">) => void
  onMore?: () => void
}) {
  const { area, thing, party } = selection
  const row = (
    pair: AccessPair,
    {
      id,
      name,
      on,
      by,
    }: { id: string; name: string; on: boolean } & Pick<AccessSelection, "by">
  ) => {
    const known = parties.find((one) => one.id === pair.party)
    const place = placeOf(draft, pair.thing, area)
    const level = levelAt(draft, place, pair.party)
    const changed = !sameLevel(level, levelAt(saved, place, pair.party))
    return (
      <li key={id}>
        <button
          type="button"
          data-node={id}
          aria-pressed={on}
          onClick={() => onSelect({ ...pair, by })}
          className={ROW}
        >
          <span className="font-medium">{name}</span>
          <span className={cn("text-xs", changed && "font-semibold")}>
            {known === undefined ? "" : levelText(known, level, place.area)}
            {changed ? ", changed" : ""}
          </span>
        </button>
      </li>
    )
  }
  const areas = things.filter(({ id }) => id.startsWith("area:"))
  const others = things.filter(({ id }) => !id.startsWith("area:"))
  const thingRow = ({ id, name }: { id: string; name: string }) =>
    row({ thing: id, party }, { id, name, on: id === thing, by: "party" })
  return (
    <div className="flex flex-col gap-3 px-2 pb-3">
      <ul aria-label="Who">
        {parties.map(({ id, name }) =>
          row({ thing, party: id }, { id, name, on: id === party, by: "thing" })
        )}
      </ul>
      <ul aria-label="Areas" className="border-t pt-3">
        {areas.map(thingRow)}
      </ul>
      {others.length === 0 && rest === 0 ? null : (
        <ul aria-label="Senders and topics" className="border-t pt-3">
          {others.map(thingRow)}
          {rest > 0 ? (
            <li>
              <button type="button" onClick={onMore} className={ROW}>
                {rest} more
              </button>
            </li>
          ) : null}
        </ul>
      )}
    </div>
  )
}
