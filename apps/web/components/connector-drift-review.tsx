"use client"

import { TriangleAlert } from "lucide-react"
import * as React from "react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { authenticatorCopy, useAuthenticatorLabel } from "@/lib/authenticator"
import { repinConnector } from "@/lib/connector-repin"
import {
  displayName,
  type DriftedConnector,
  type UpdatableConnector,
} from "@/lib/connectors"

type RepinState =
  | { status: "idle" }
  | { status: "signing" }
  | { status: "failed"; message: string }

function RepinAction({
  connector,
  drift,
  shown,
  onRepinned,
}: {
  connector: string
  /** The hash of the manifest that `drift` lists line by line (manifestFacts); only it is signed. */
  shown?: string
  drift: { added: readonly string[]; removed: readonly string[] }
  onRepinned: () => void
}) {
  const copy = authenticatorCopy(useAuthenticatorLabel())
  const [state, setState] = React.useState<RepinState>({ status: "idle" })
  const signing = state.status === "signing"

  async function start() {
    setState({ status: "signing" })
    const outcome = await (shown === undefined
      ? repinConnector(connector, drift)
      : repinConnector(connector, drift, { shown }))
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
      <ConfirmButton
        strength="passkey"
        action="Approve"
        variant="outline"
        busy={signing}
        onConfirm={start}
        className="min-h-11 self-start"
      />
      {signing ? (
        <p role="status" className="sr-only">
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

/** The tools that come and go, and the one approval of exactly those. */
function ToolChanges({
  title,
  label,
  drift,
  ...action
}: {
  title: string
  label: string
} & React.ComponentProps<typeof RepinAction>) {
  return (
    <section aria-label={label} className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{title}</span>
      <ul className="flex flex-col gap-0.5 font-mono text-xs break-all">
        {drift.added.map((tool) => (
          <li key={`added-${tool}`}>
            <span aria-label="Added">+</span> {tool}
          </li>
        ))}
        {drift.removed.map((tool) => (
          <li key={`removed-${tool}`}>
            <span aria-label="Removed">-</span> {tool}
          </li>
        ))}
      </ul>
      <RepinAction drift={drift} {...action} />
    </section>
  )
}

/** The tools that changed on a connector the gate turned off for drift, and the signed re-pin. */
export function DriftReview({
  connector,
  onRepinned,
}: {
  connector: DriftedConnector
  onRepinned: () => void
}) {
  return (
    <ToolChanges
      title="What changed"
      label={`What changed, ${displayName(connector.name)}`}
      connector={connector.name}
      drift={connector.drift}
      onRepinned={onRepinned}
    />
  )
}

/**
 * A newer setup for a connector that still works on its old one: what would change, and the signed
 * re-pin. Nothing about the connector changes until then.
 */
export function UpdateReview({
  connector,
  onRepinned,
}: {
  connector: UpdatableConnector
  onRepinned: () => void
}) {
  return (
    <ToolChanges
      title="What would change"
      label={`New setup, ${displayName(connector.name)}`}
      connector={connector.name}
      drift={connector.update}
      shown={connector.update.manifestHash}
      onRepinned={onRepinned}
    />
  )
}
