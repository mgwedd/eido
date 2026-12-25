"use client"

import * as React from "react"

import {
  ACCESS_AREAS,
  areaThing,
  type AccessArea,
  type AccessParty,
  type GateAccessRules,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  extrasOf,
  groupOf,
  levelAt,
  levelText,
  nameOf,
  placeOf,
} from "@/lib/access/draft"

const KINDS = [
  { kind: "area", title: "Areas" },
  { kind: "sender", title: "Kinds of sender" },
  { kind: "topic", title: "Topics" },
  { kind: "company", title: "Companies" },
  { kind: "person", title: "People" },
  { kind: "rule", title: "More than one" },
  { kind: "item", title: "Single items" },
] as const

/** Every thing whose name holds what was typed, in the order the list shows them. */
export function findThings(
  rules: GateAccessRules,
  query: string
): { title: string; things: string[] }[] {
  const wanted = query.trim().toLowerCase()
  const all = [
    ...(wanted === "" ? [] : ACCESS_AREAS.map(areaThing)),
    ...extrasOf(rules),
  ].filter((thing) => nameOf(rules, thing).toLowerCase().includes(wanted))
  const kindOf = (thing: string) =>
    thing.startsWith("area:")
      ? "area"
      : thing.startsWith("item:")
        ? "item"
        : (groupOf(rules, thing)?.kind ?? "rule")
  return KINDS.flatMap(({ kind, title }) => {
    const things = all.filter((thing) => kindOf(thing) === kind)
    return things.length === 0 ? [] : [{ title, things }]
  })
}

/** Everything the graph has no room for, with what the selected party gets of each. */
export function AccessGroupList({
  rules,
  query,
  area,
  party,
  onPick,
  onAdd,
  onClose,
}: {
  rules: GateAccessRules
  query: string
  area: AccessArea
  party: AccessParty
  onPick: (thing: string) => void
  /** Adds what was typed and is not there. */
  onAdd: (name: string) => void
  onClose: () => void
}) {
  const found = findThings(rules, query)
  const typed = query.trim()
  const known = found.some(({ things }) =>
    things.some(
      (thing) => nameOf(rules, thing).toLowerCase() === typed.toLowerCase()
    )
  )
  return (
    <div
      role="region"
      aria-label="Everything you can pick"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return
        event.stopPropagation()
        onClose()
      }}
      className="absolute inset-y-0 left-0 z-10 w-[min(22rem,92%)] overflow-y-auto border-r bg-card px-4 py-3"
    >
      <div className="flex items-center justify-between">
        <p role="status" className="text-sm text-muted-foreground">
          {found.length === 0
            ? "No match"
            : `${String(found.flatMap((kind) => kind.things).length)} found`}
        </p>
        <Button
          variant="ghost"
          size="sm"
          className="min-h-11"
          onClick={onClose}
        >
          Done
        </Button>
      </div>
      {typed === "" || known ? null : (
        <Button
          variant="outline"
          className="my-2 min-h-11"
          onClick={() => onAdd(typed)}
        >
          Add “{typed}”
        </Button>
      )}
      {found.map(({ title, things }) => (
        <section key={title} aria-label={title}>
          <h3 className="pt-3 pb-1 text-xs text-muted-foreground">{title}</h3>
          <ul>
            {things.map((thing) => {
              const place = placeOf(rules, thing, area)
              return (
                <li key={thing} className="border-b last:border-b-0">
                  <button
                    type="button"
                    onClick={() => onPick(thing)}
                    className="flex min-h-11 w-full items-center justify-between gap-3 rounded-md text-left text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
                  >
                    <span className="truncate">{nameOf(rules, thing)}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {levelText(
                        party,
                        levelAt(rules, place, party.id),
                        place.area
                      )}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </div>
  )
}
