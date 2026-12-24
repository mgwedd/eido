"use client"

import * as React from "react"

import { cn } from "@eido/ui/lib/utils"
import {
  graphHeight,
  place,
  rowsFor,
  SPAN,
  wire,
  type Side,
} from "@/lib/connection-graph"
import type { Connection } from "@/lib/connections"

function strokeOf({ mark, needsYou }: Connection): string {
  if (mark === "waits") return "stroke-wait [stroke-dasharray:5_4]"
  if (mark === "stopped")
    return needsYou ? "stroke-destructive" : "stroke-muted-foreground"
  return "stroke-flow"
}

/** The lines between eido and the connections on one side; one that is not connected has none. */
function Wires({
  side,
  rows,
  placed,
  className,
}: {
  side: Side
  rows: number
  placed: readonly { connection: Connection; row: number }[]
  className: string
}) {
  return (
    <svg
      aria-hidden
      viewBox={`0 0 ${SPAN} ${graphHeight(rows)}`}
      preserveAspectRatio="none"
      className={cn("size-full fill-none stroke-2", className)}
    >
      {placed
        .filter(({ connection }) => connection.mark !== "none")
        .flatMap(({ connection, row }) =>
          wire({
            side,
            row,
            rows,
            stopped: connection.mark === "stopped",
          }).map((d) => (
            <path
              key={`${connection.id} ${d}`}
              d={d}
              data-wire={connection.id}
              vectorEffect="non-scaling-stroke"
              className={strokeOf(connection)}
            />
          ))
        )}
    </svg>
  )
}

/**
 * eido in the middle and every connection around it: a solid line works, a dashed one waits for
 * the owner, a gap is stopped, no line is not connected. The connections are a list of buttons that
 * say the same in words. In a narrow card they stand in one column beside eido.
 */
export function ConnectionGraph({
  connections,
  chosen,
  onChoose,
}: {
  connections: readonly Connection[]
  chosen: string | undefined
  onChoose: (id: string) => void
}) {
  const wide = connections.map((connection, index) => ({
    connection,
    ...place(index),
  }))
  const narrow = connections.map((connection, row) => ({ connection, row }))
  const rows = rowsFor(connections.length)
  const spans = {
    "--narrow-rows": connections.length,
    "--wide-rows": rows,
  } as React.CSSProperties
  const allRows =
    "[grid-row:1/span_var(--narrow-rows)] @min-[18rem]/graph:[grid-row:1/span_var(--wide-rows)]"
  return (
    <div className="@container/graph">
      <div
        style={spans}
        className="grid auto-rows-[3.25rem] grid-cols-[3rem_2rem_minmax(0,1fr)] gap-y-2 @min-[18rem]/graph:grid-cols-[min(10rem,calc(50%-3.25rem))_minmax(0,1fr)_3rem_minmax(0,1fr)_min(10rem,calc(50%-3.25rem))]"
      >
        <span
          aria-hidden
          className={cn(
            "col-start-1 flex size-12 items-center justify-center self-center rounded-full border-2 border-flow text-xs font-semibold @min-[18rem]/graph:col-start-3",
            allRows
          )}
        >
          eido
        </span>
        <Wires
          side="right"
          rows={connections.length}
          placed={narrow}
          className={cn("col-start-2 @min-[18rem]/graph:hidden", allRows)}
        />
        {(["left", "right"] as const).map((side) => (
          <Wires
            key={side}
            side={side}
            rows={rows}
            placed={wide.filter((node) => node.side === side)}
            className={cn(
              "hidden @min-[18rem]/graph:block",
              side === "left" ? "col-start-2" : "col-start-4",
              allRows
            )}
          />
        ))}
        <ul role="list" aria-label="Connections" className="contents">
          {wide.map(({ connection, side, row }, index) => {
            const at = {
              "--narrow-row": index + 1,
              "--wide-row": row + 1,
            } as React.CSSProperties
            return (
              <li
                key={connection.id}
                style={at}
                className={cn(
                  "col-start-3 [grid-row:var(--narrow-row)] @min-[18rem]/graph:[grid-row:var(--wide-row)]",
                  side === "left"
                    ? "@min-[18rem]/graph:col-start-1"
                    : "@min-[18rem]/graph:col-start-5"
                )}
              >
                <button
                  type="button"
                  aria-pressed={connection.id === chosen}
                  onClick={() => onChoose(connection.id)}
                  className="flex size-full flex-col justify-center rounded-xl border bg-card px-2.5 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-pressed:border-foreground"
                >
                  <span
                    className={cn(
                      "w-full truncate text-sm font-medium",
                      connection.mark === "none" && "text-muted-foreground"
                    )}
                  >
                    {connection.name}
                  </span>{" "}
                  <span className="w-full truncate text-xs text-muted-foreground">
                    {connection.status}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}
