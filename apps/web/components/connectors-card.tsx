"use client"

import Link from "next/link"

import { buttonVariants } from "@eido/ui/components/button"
import { DaySection, DaySkeleton, ReadProblem } from "@/components/day-section"
import { Dot, ThingRow, ThingRows } from "@/components/things/marks"
import { MAC_OFFLINE, macOffline } from "@/lib/connector-trouble"
import type { Connector } from "@/lib/connectors"
import type { SetupProblem } from "@/lib/setup/setup"
import { thingHref } from "@/lib/things"
import { catalogConnectorRows, connectorSummary } from "@/lib/today-connectors"

export type ConnectorsState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "offline" }
  | {
      status: "ready"
      connectors: Connector[]
      problems: readonly SetupProblem[]
    }

/** Every built-in connection with how it is doing, and the way to connect or repair it. */
export function ConnectorsSection({
  state,
  now,
  onRetry,
}: {
  state: ConnectorsState
  now: Date
  onRetry: () => void
}) {
  return (
    <DaySection
      title="Connections"
      aside={
        state.status === "ready" ? (
          <p role="status" className="text-sm text-muted-foreground">
            {connectorSummary(state.connectors)}
          </p>
        ) : null
      }
    >
      {state.status === "loading" ? (
        <>
          <p role="status" className="sr-only">
            Loading connections…
          </p>
          <DaySkeleton rows={2} />
        </>
      ) : null}
      {state.status === "error" || state.status === "offline" ? (
        <ReadProblem text="Couldn't load your connections." onRetry={onRetry} />
      ) : null}
      {state.status === "ready" && macOffline(state.connectors) ? (
        <p role="status" className="text-sm" data-slot="offline-notice">
          {MAC_OFFLINE}
        </p>
      ) : null}
      {state.status === "ready" ? (
        <ThingRows>
          {catalogConnectorRows(state.connectors, state.problems, now).map(
            (row) => (
              <li key={row.id}>
                <ThingRow
                  mark={<Dot mark={row.mark} />}
                  title={row.name}
                  detail={
                    row.detail === ""
                      ? row.status
                      : row.mark === "so"
                        ? row.detail
                        : `${row.status}. ${row.detail}`
                  }
                >
                  {row.action === null ? null : (
                    <Link
                      href={thingHref("connections", { connector: row.id })}
                      aria-label={`${row.action}: ${row.name}`}
                      className={buttonVariants({
                        variant: "outline",
                        className: "min-h-11",
                      })}
                    >
                      {row.action}
                    </Link>
                  )}
                </ThingRow>
              </li>
            )
          )}
        </ThingRows>
      ) : null}
    </DaySection>
  )
}
