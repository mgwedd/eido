"use client"

import { TriangleAlert, WifiOff } from "lucide-react"
import * as React from "react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import { Skeleton } from "@eido/ui/components/skeleton"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { authenticatorCopy, useAuthenticatorLabel } from "@/lib/authenticator"
import { pinConnector, repinConnector } from "@/lib/connector-repin"
import type { RepinOutcome } from "@/lib/connector-repin"
import {
  bridgeNotice,
  breakerLabel,
  disabledByDrift,
  displayName,
  formatDate,
  formatDateTime,
  healthLabel,
  invitationsWait,
  loadConnectors,
  sessionNotice,
  sessionUnavailable,
  type Connector,
  type Unpinned,
} from "@/lib/connectors"

type ConnectorsState =
  | { status: "loading" }
  | { status: "error" }
  | {
      status: "ready"
      connectors: Connector[]
      unpinned: Unpinned[]
      asOf?: string
    }
  | { status: "offline" }

function useConnectors(): { state: ConnectorsState; retry: () => void } {
  const [state, setState] = React.useState<ConnectorsState>({
    status: "loading",
  })
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    const controller = new AbortController()
    void loadConnectors(controller.signal).then((next) => {
      if (controller.signal.aborted) return
      if (next.status === "unauthenticated") {
        window.location.replace(
          expiredUnlockUrl(window.location.pathname + window.location.search)
        )
        return
      }
      setState(next)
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

/** The signed `manifest.pin` button: Review and re-pin after drift, or Review and pin. */
function PinAction({
  label,
  sign,
  onRepinned,
}: {
  label: string
  sign: () => Promise<RepinOutcome>
  onRepinned: () => void
}) {
  const copy = authenticatorCopy(useAuthenticatorLabel())
  const [state, setState] = React.useState<RepinState>({ status: "idle" })
  const signing = state.status === "signing"

  async function start() {
    setState({ status: "signing" })
    const outcome = await sign()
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
        {label}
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

function ConnectorCard({
  connector,
  onRepinned,
}: {
  connector: Connector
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
            <PinAction
              label="Review and re-pin"
              sign={() => repinConnector(connector.name, connector.drift)}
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
      </CardContent>
    </Card>
  )
}

function UnpinnedCard({
  connector,
  onPinned,
}: {
  connector: Unpinned
  onPinned: () => void
}) {
  const headingId = `connector-${connector.name}`
  const name = displayName(connector.name)
  return (
    <Card role="group" aria-labelledby={headingId}>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <h2 id={headingId} className="text-base font-semibold">
            {name}
          </h2>
          <Badge variant="outline">Not pinned</Badge>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <section aria-label={`Tools, ${name}`} className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Tools</span>
          <ul className="flex flex-col gap-0.5 font-mono text-xs break-all">
            {connector.operations.map((tool) => (
              <li key={tool}>{tool}</li>
            ))}
          </ul>
          <PinAction
            label="Review and pin"
            sign={() => pinConnector(connector.name, connector.operations)}
            onRepinned={onPinned}
          />
        </section>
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
      </CardContent>
    </Card>
  )
}

/** "3 connectors", or "3 connectors, 1 not pinned" when some are placed but not pinned. */
function countLabel(pinned: number, unpinned: number): string {
  const total = pinned + unpinned
  const all = total === 1 ? "1 connector" : `${total} connectors`
  return unpinned === 0 ? all : `${all}, ${unpinned} not pinned`
}

function ConnectorList({
  connectors,
  unpinned,
  onRepinned,
}: {
  connectors: readonly Connector[]
  unpinned: readonly Unpinned[]
  onRepinned: () => void
}) {
  const notice = bridgeNotice(connectors)
  const session = sessionNotice(connectors)
  return (
    <>
      <p role="status" className="sr-only" data-slot="count">
        {countLabel(connectors.length, unpinned.length)}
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
        {connectors.map((connector) => (
          <ConnectorCard
            key={connector.name}
            connector={connector}
            onRepinned={onRepinned}
          />
        ))}
        {unpinned.map((connector) => (
          <UnpinnedCard
            key={connector.name}
            connector={connector}
            onPinned={onRepinned}
          />
        ))}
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
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-40 w-full" />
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
  if (state.connectors.length === 0 && state.unpinned.length === 0)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        No connectors are configured.
      </p>
    )
  return (
    <ConnectorList
      connectors={state.connectors}
      unpinned={state.unpinned}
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
          {state.status === "ready" &&
          state.connectors.length + state.unpinned.length > 0 &&
          state.asOf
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
