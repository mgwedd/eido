"use client"

import * as React from "react"

import { Exact } from "@/components/exact"
import type { GroupChange, Holding } from "@/lib/access/holdings"

const FEW = 3

/** A few of what stands behind a name, and all of it after a press. */
function Entries({
  label,
  entries,
}: {
  label?: string
  entries: readonly string[]
}) {
  const [all, setAll] = React.useState(false)
  const more = entries.length - FEW
  if (entries.length === 0) return null
  return (
    <div className="[overflow-wrap:anywhere] text-muted-foreground">
      {label === undefined ? null : (
        <>
          <Exact>{label}</Exact>:{" "}
        </>
      )}
      {(all ? entries : entries.slice(0, FEW)).map((entry, index) => (
        <React.Fragment key={index}>
          {index === 0 ? null : ", "}
          <Exact>{entry}</Exact>
        </React.Fragment>
      ))}
      {more > 0 ? (
        <>
          {" "}
          <button
            type="button"
            aria-expanded={all}
            onClick={() => setAll(!all)}
            className="min-h-11 rounded-md px-1 text-foreground underline underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            {all ? "Show less" : `and ${String(more)} more`}
          </button>
        </>
      ) : null}
    </div>
  )
}

/** What the groups of a rule stand for, each under its name where there are two. */
export function Holdings({ holdings }: { holdings: readonly Holding[] }) {
  return holdings.map(({ id, name, entries }) => (
    <Entries
      key={id}
      entries={entries}
      {...(holdings.length > 1 ? { label: name } : {})}
    />
  ))
}

/** The people and topics that are signed anew, each with what is different. */
export function GroupRows({ changes }: { changes: readonly GroupChange[] }) {
  if (changes.length === 0) return null
  return (
    <ul aria-label="People and topics" className="flex flex-col gap-1">
      {changes.map(({ id, name, what, parts }) => (
        <li key={id}>
          <span className="font-medium">
            <Exact>{name}</Exact>:
          </span>{" "}
          {what.toLowerCase()}
          {parts.map((part) => (
            <Entries key={part.label} {...part} />
          ))}
        </li>
      ))}
    </ul>
  )
}
