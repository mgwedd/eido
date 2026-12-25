"use client"

import * as React from "react"

import type { GateRoutine } from "@eido/schemas"
import {
  DateField,
  NumberField,
  PeopleFields,
  Pills,
} from "@/components/routines/picker-parts"
import { emptyEnds, type Ends } from "@/lib/routines/edit"

const KINDS = [
  { value: "never", label: "I stop it" },
  { value: "date", label: "A date" },
  { value: "runs", label: "A number of times" },
  { value: "mail", label: "Mail arrives" },
] as const

/** When a routine stops by itself. A kind picked again has what it had before. */
export function EndsPicker({
  ends,
  today,
  onChange,
}: {
  ends: GateRoutine["ends"]
  today: string
  onChange: (ends: Ends | undefined) => void
}) {
  const [kept, setKept] = React.useState<Partial<Record<Ends["type"], Ends>>>(
    {}
  )
  return (
    <>
      <Pills
        label="Goes on until"
        value={ends?.type ?? "never"}
        options={KINDS}
        onChange={(to) => {
          if (ends !== undefined) setKept({ ...kept, [ends.type]: ends })
          onChange(
            to === "never" ? undefined : (kept[to] ?? emptyEnds(to, today))
          )
        }}
      />
      {ends?.type === "date" ? (
        <DateField
          label="Last day"
          value={ends.date}
          onChange={(date) => onChange({ ...ends, date })}
        />
      ) : ends?.type === "runs" ? (
        <NumberField
          label="Times"
          value={ends.runs}
          min={1}
          max={1000}
          onChange={(runs) => onChange({ ...ends, runs })}
        />
      ) : ends?.type === "mail" ? (
        <PeopleFields
          value={ends.people}
          onChange={(people) => onChange({ ...ends, people })}
        />
      ) : null}
    </>
  )
}
