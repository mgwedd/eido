"use client"

import { ChevronRight, TriangleAlert, WifiOff } from "lucide-react"
import Link from "next/link"
import * as React from "react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { DriftReview, UpdateReview } from "@/components/connector-drift-review"
import { EntityQuestion } from "@/components/connector-entity-question"
import { ConnectorCardsSkeleton } from "@/components/skeletons"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  MAC_OFFLINE,
  connectorProblem,
  macOffline,
  unreachable,
} from "@/lib/connector-problem"
import {
  catalogRows,
  bridgeNotice,
  breakerLabel,
  awaitsUpdate,
  disabledByDrift,
  displayName,
  formatDate,
  formatDateTime,
  healthLabel,
  invitationsWait,
  isSetUp,
  loadConnectors,
  loadSyncStatus,
  sessionNotice,
  sessionUnavailable,
  statusTime,
  syncFailureMessage,
  type CatalogRow,
  type Connector,
  type SyncOutcome,
  type SyncStatus,
} from "@/lib/connectors"

type ConnectorsState =
  | { status: "loading" }
  | { status: "error" }
  | {
      status: "ready"
      connectors: Connector[]
      asOf?: string
      /** Core's last sync outcome per connector; empty when core sent none. */
      syncStatus?: SyncStatus
    }
  | { status: "offline" }

function useConnectors(): { state: ConnectorsState; retry: () => void } {
  const [state, setState] = React.useState<ConnectorsState>({
    status: "loading",
  })
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    const controller = new AbortController()
    void Promise.all([
      loadConnectors(controller.signal),
      loadSyncStatus(controller.signal),
    ]).then(([loaded, syncStatus]) => {
      if (controller.signal.aborted) return
      if (loaded.status === "unauthenticated") {
        window.location.replace(
          expiredUnlockUrl(window.location.pathname + window.location.search)
        )
        return
      }
      setState(
        keepShown<ConnectorsState>(
          loaded.status === "ready" ? { ...loaded, syncStatus } : loaded
        )
      )
    })
    return () => controller.abort()
  }, [attempt])
  useRefreshOnReturn(() => setAttempt((n) => n + 1))

  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    setAttempt((n) => n + 1)
  }, [])
  return { state, retry }
}

function Fact({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-sm break-words">{children}</dd>
    </div>
  )
}

function SetupLink({ href, label }: { href: string; label: string }) {
  return (
    <Link
      href={href}
      className={`${buttonVariants({ variant: "outline" })} min-h-11 self-start`}
    >
      {label}
    </Link>
  )
}

/** A catalog connector that is not connected: its status and the way to set it up, if the web app has one. */
function NotConnectedCard({ row }: { row: CatalogRow }) {
  const headingId = `connector-${row.id}`
  return (
    <Card role="group" aria-labelledby={headingId}>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <h2 id={headingId} className="text-base font-semibold">
            {row.name}
          </h2>
          <Badge variant="outline">Not connected</Badge>
        </div>
      </CardHeader>
      {row.setup === null ? null : (
        <CardContent className="flex flex-col">
          <SetupLink href={row.setup.href} label="Connect" />
        </CardContent>
      )}
    </Card>
  )
}

/** Core's last sync outcome on a card: the failure with its reason, and the owner's question when an entity is missing. */
function SyncFailure({
  outcome,
}: {
  outcome: Extract<SyncOutcome, { outcome: "failed" }>
}) {
  return (
    <div className="flex flex-col gap-1">
      <p role="status" className="text-sm" data-slot="sync-status">
        {syncFailureMessage(outcome.reason)}
      </p>
      {outcome.reason === "entity_required" ? (
        <EntityQuestion connector={displayName(outcome.name)} />
      ) : null}
    </div>
  )
}

/** What the gate keeps about a connector, for whoever debugs it: closed until asked for. */
function ConnectorDetails({
  connector,
  sync,
}: {
  connector: Connector
  sync: SyncOutcome | undefined
}) {
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={
          <Button
            variant="ghost"
            className="group/details min-h-11 self-start px-0"
          />
        }
      >
        <ChevronRight
          aria-hidden
          className="transition-transform group-data-panel-open/details:rotate-90"
        />
        Details
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-3 pt-1">
        {connector.lastError ? (
          <p className="text-sm break-words" data-testid="last-error">
            Last error: {connector.lastError}
          </p>
        ) : null}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
          {sync ? (
            <Fact label="Last core sync">
              <time dateTime={sync.at}>{formatDateTime(sync.at)}</time>
            </Fact>
          ) : null}
          {sessionUnavailable(connector) ? null : (
            <Fact label="Failures">{connector.consecutiveFailures}</Fact>
          )}
          <Fact label="Breaker">{breakerLabel(connector.health)}</Fact>
          <Fact label="Next probe">
            {connector.nextAttemptAt ? (
              <time dateTime={connector.nextAttemptAt}>
                {formatDateTime(connector.nextAttemptAt)}
              </time>
            ) : (
              "None scheduled"
            )}
          </Fact>
          <Fact label="Pinned">
            <time dateTime={connector.pinnedAt}>
              {formatDate(connector.pinnedAt)}
            </time>
          </Fact>
        </dl>
        {connector.manifestHash ? (
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">Manifest</span>
            <code className="font-mono text-xs break-all">
              {connector.manifestHash}
            </code>
          </div>
        ) : null}
        {connector.scopes.length > 0 ? (
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">Scopes</span>
            <ul className="flex flex-col gap-0.5 text-xs break-all">
              {connector.scopes.map((scope) => (
                <li key={scope}>{scope}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  )
}

function ConnectorCard({
  connector,
  setup,
  sync,
  now,
  explained,
  onRepinned,
}: {
  connector: Connector
  setup: CatalogRow["setup"]
  sync: SyncOutcome | undefined
  now: Date
  /** The line above the cards already says why this one is paused. */
  explained: boolean
  onRepinned: () => void
}) {
  const problem = connectorProblem(connector, now)
  const headingId = `connector-${connector.name}`
  return (
    <Card role="group" aria-labelledby={headingId}>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <h2 id={headingId} className="text-base font-semibold">
            {displayName(connector.name)}
          </h2>
          <Badge variant={problem?.needsOwner ? "destructive" : "outline"}>
            {healthLabel(connector)}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {problem && !explained ? (
          <p className="text-sm" data-slot="connector-problem">
            {problem.why} {problem.step}
          </p>
        ) : null}
        {invitationsWait(connector) ? (
          <p className="text-sm">
            Invitations wait while Bridge is paused. They are sent when it
            recovers.
          </p>
        ) : null}
        {/* A failed run says nothing more than the connector's own problem does. */}
        {sync?.outcome === "failed" &&
        (sync.reason !== "run_failed" || problem === null) ? (
          <SyncFailure outcome={sync} />
        ) : null}
        {connector.lastSuccessAt ? (
          <p className="text-xs text-muted-foreground">
            Last sync{" "}
            <time dateTime={connector.lastSuccessAt}>
              {formatDateTime(connector.lastSuccessAt)}
            </time>
          </p>
        ) : null}
        {disabledByDrift(connector) ? (
          <DriftReview connector={connector} onRepinned={onRepinned} />
        ) : awaitsUpdate(connector) ? (
          <UpdateReview connector={connector} onRepinned={onRepinned} />
        ) : null}
        {setup === null ? null : (
          <SetupLink href={setup.href} label={setup.connectedLabel} />
        )}
        <ConnectorDetails connector={connector} sync={sync} />
      </CardContent>
    </Card>
  )
}

function ConnectorList({
  connectors,
  syncStatus,
  now,
  onRepinned,
}: {
  connectors: readonly Connector[]
  syncStatus: SyncStatus
  now: Date
  onRepinned: () => void
}) {
  // An alert that a connector stopped opens this page without saying which, so what needs the
  // owner comes first; the rest keep the catalog's order.
  const catalog = catalogRows(connectors)
  const stopped = (row: CatalogRow) =>
    row.connector !== undefined &&
    connectorProblem(row.connector, now)?.needsOwner === true
  const rows = [
    ...catalog.filter(stopped),
    ...catalog.filter((row) => !stopped(row)),
  ]
  const notice = bridgeNotice(connectors)
  const session = sessionNotice(connectors)
  const offline = macOffline(connectors)
  // The cards render after the load, so the browser cannot scroll to a `#connector-…` link itself.
  React.useEffect(() => {
    const target = decodeURIComponent(window.location.hash.slice(1))
    if (target !== "") document.getElementById(target)?.scrollIntoView()
  }, [])
  return (
    <>
      <p role="status" className="sr-only" data-slot="count">
        {`${rows.filter((row) => isSetUp(row.connector)).length} of ${rows.length} connected`}
      </p>
      {offline ? (
        <Alert role={undefined}>
          <WifiOff aria-hidden />
          <AlertDescription role="status" data-slot="offline-notice">
            {MAC_OFFLINE}
          </AlertDescription>
        </Alert>
      ) : null}
      {notice ? (
        <Alert role={undefined}>
          <TriangleAlert aria-hidden />
          <AlertDescription>
            <b>{notice.title}</b> {notice.detail}
          </AlertDescription>
        </Alert>
      ) : null}
      {session ? (
        <Alert role={undefined}>
          <AlertDescription role="status" data-slot="session-notice">
            {session}
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,380px),1fr))] items-start gap-4">
        {rows.map((row) =>
          !isSetUp(row.connector) ? (
            <NotConnectedCard key={row.id} row={row} />
          ) : (
            <ConnectorCard
              key={row.id}
              connector={row.connector}
              setup={row.setup}
              now={now}
              explained={offline && unreachable(row.connector)}
              sync={syncStatus.find((s) => s.name === row.connector?.name)}
              onRepinned={onRepinned}
            />
          )
        )}
      </div>
    </>
  )
}

function ConnectorsBody({
  state,
  onRetry,
}: {
  state: ConnectorsState
  onRetry: () => void
}) {
  if (state.status === "loading")
    return (
      <>
        <p role="status" className="sr-only">
          Loading connectors…
        </p>
        <ConnectorCardsSkeleton />
      </>
    )
  if (state.status === "error" || state.status === "offline")
    return (
      <>
        {state.status === "offline" ? (
          <Alert role={undefined}>
            <WifiOff aria-hidden />
            <AlertDescription role="status">
              Offline. Connector status is not stored on this device.
            </AlertDescription>
          </Alert>
        ) : (
          <p role="alert" className="text-sm">
            Could not read connector status from the gate.
          </p>
        )}
        <Button
          variant="outline"
          onClick={onRetry}
          className="min-h-11 self-start"
        >
          Retry
        </Button>
      </>
    )
  return (
    <ConnectorList
      connectors={state.connectors}
      syncStatus={state.syncStatus ?? []}
      now={statusTime(state.asOf)}
      onRepinned={onRetry}
    />
  )
}

function ConnectorsView() {
  const { state, retry } = useConnectors()
  return (
    <>
      <header className="flex flex-col gap-0.5">
        <h1 className="text-xl font-semibold tracking-tight">Connectors</h1>
        <p className="min-h-5 text-sm text-muted-foreground">
          {state.status === "ready" && state.asOf
            ? `Status as of ${formatDateTime(state.asOf)}`
            : null}
        </p>
      </header>
      <ConnectorsBody state={state} onRetry={retry} />
    </>
  )
}

export { ConnectorsBody, ConnectorsView }
export type { ConnectorsState }
