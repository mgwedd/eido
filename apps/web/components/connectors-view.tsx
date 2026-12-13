"use client"

import { TriangleAlert, WifiOff } from "lucide-react"
import Link from "next/link"
import * as React from "react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import { ConnectorCardsSkeleton } from "@/components/skeletons"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { authenticatorCopy, useAuthenticatorLabel } from "@/lib/authenticator"
import { repinConnector } from "@/lib/connector-repin"
import {
  catalogRows,
  bridgeNotice,
  breakerLabel,
  disabledByDrift,
  displayName,
  formatDate,
  formatDateTime,
  healthLabel,
  invitationsWait,
  loadConnectors,
  loadSyncStatus,
  sessionNotice,
  sessionUnavailable,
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
      setState(loaded.status === "ready" ? { ...loaded, syncStatus } : loaded)
    })
    return () => controller.abort()
  }, [attempt])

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

type RepinState =
  | { status: "idle" }
  | { status: "signing" }
  | { status: "failed"; message: string }

function RepinAction({
  connector,
  drift,
  onRepinned,
}: {
  connector: string
  drift: { added: readonly string[]; removed: readonly string[] }
  onRepinned: () => void
}) {
  const copy = authenticatorCopy(useAuthenticatorLabel())
  const [state, setState] = React.useState<RepinState>({ status: "idle" })
  const signing = state.status === "signing"

  async function start() {
    setState({ status: "signing" })
    const outcome = await repinConnector(connector, drift)
    if (outcome.ok) {
      onRepinned()
      return
    }
    if (outcome.expired) {
      window.location.replace(
        expiredUnlockUrl(window.location.pathname + window.location.search)
      )
      return
    }
    setState({ status: "failed", message: outcome.message })
  }

  return (
    <div className="flex flex-col gap-2">
      <Button
        variant="outline"
        disabled={signing}
        onClick={() => void start()}
        className="min-h-11 self-start"
      >
        Review and re-pin
      </Button>
      {signing ? (
        <p role="status" className="text-sm text-muted-foreground">
          Waiting for {copy.waitingFor}…
        </p>
      ) : null}
      {state.status === "failed" ? (
        <Alert variant="destructive">
          <TriangleAlert aria-hidden />
          <AlertDescription>{state.message}</AlertDescription>
        </Alert>
      ) : null}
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

/** A catalog connector the gate has no row for: its status and the way to set it up, if the web app has one. */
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

/** Core's last sync outcome on a card: the failure with its reason, and a way to fix a missing entity. */
function SyncFailure({
  outcome,
}: {
  outcome: Extract<SyncOutcome, { outcome: "failed" }>
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <p role="status" className="text-sm" data-slot="sync-status">
        {syncFailureMessage(outcome.reason)}
      </p>
      {outcome.reason === "entity_required" ? (
        <Link
          href="/profile"
          className={`${buttonVariants({ variant: "link" })} min-h-11`}
        >
          Open Profile
        </Link>
      ) : null}
    </div>
  )
}

function ConnectorCard({
  connector,
  setup,
  sync,
  onRepinned,
}: {
  connector: Connector
  setup: CatalogRow["setup"]
  sync: SyncOutcome | undefined
  onRepinned: () => void
}) {
  const unavailable = sessionUnavailable(connector)
  const open = !unavailable && connector.enabled && connector.health === "open"
  const headingId = `connector-${connector.name}`
  return (
    <Card role="group" aria-labelledby={headingId}>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <h2 id={headingId} className="text-base font-semibold">
            {displayName(connector.name)}
          </h2>
          <Badge
            variant={!connector.enabled || open ? "destructive" : "outline"}
          >
            {healthLabel(connector)}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {disabledByDrift(connector) ? (
          <p className="text-sm">
            Disabled: the tool manifest changed since it was pinned.
          </p>
        ) : !connector.enabled ? (
          <p className="text-sm">
            Disabled: the gate refuses reads from this connector until it is
            pinned again.
          </p>
        ) : null}
        {unavailable ? <p className="text-sm">Signed out on the Mac</p> : null}
        {invitationsWait(connector) ? (
          <p className="text-sm">
            Invitations wait while Bridge is paused. They are sent when it
            recovers.
          </p>
        ) : null}
        {sync?.outcome === "failed" ? <SyncFailure outcome={sync} /> : null}
        {connector.lastError ? (
          <p className="text-sm break-words" data-testid="last-error">
            Last error: {connector.lastError}
          </p>
        ) : null}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
          {connector.lastSuccessAt ? (
            <Fact label="Last sync">
              <time dateTime={connector.lastSuccessAt}>
                {formatDateTime(connector.lastSuccessAt)}
              </time>
            </Fact>
          ) : null}
          {sync ? (
            <Fact label="Last core sync">
              <time dateTime={sync.at}>{formatDateTime(sync.at)}</time>
            </Fact>
          ) : null}
          {unavailable ? null : (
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
        {disabledByDrift(connector) ? (
          <section
            aria-label={`Manifest drift, ${displayName(connector.name)}`}
            className="flex flex-col gap-1"
          >
            <span className="text-xs text-muted-foreground">
              Manifest drift
            </span>
            <ul className="flex flex-col gap-0.5 font-mono text-xs break-all">
              {connector.drift.added.map((tool) => (
                <li key={`added-${tool}`}>
                  <span aria-label="Added">+</span> {tool}
                </li>
              ))}
              {connector.drift.removed.map((tool) => (
                <li key={`removed-${tool}`}>
                  <span aria-label="Removed">-</span> {tool}
                </li>
              ))}
            </ul>
            <RepinAction
              connector={connector.name}
              drift={connector.drift}
              onRepinned={onRepinned}
            />
          </section>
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
        {setup === null ? null : (
          <SetupLink href={setup.href} label={setup.connectedLabel} />
        )}
      </CardContent>
    </Card>
  )
}

function ConnectorList({
  connectors,
  syncStatus,
  onRepinned,
}: {
  connectors: readonly Connector[]
  syncStatus: SyncStatus
  onRepinned: () => void
}) {
  const rows = catalogRows(connectors)
  const notice = bridgeNotice(connectors)
  const session = sessionNotice(connectors)
  return (
    <>
      <p role="status" className="sr-only" data-slot="count">
        {`${connectors.length} of ${rows.length} connectors pinned`}
      </p>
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
          row.connector === undefined ? (
            <NotConnectedCard key={row.id} row={row} />
          ) : (
            <ConnectorCard
              key={row.id}
              connector={row.connector}
              setup={row.setup}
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
