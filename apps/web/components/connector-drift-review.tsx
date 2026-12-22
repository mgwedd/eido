"use client"

import { TriangleAlert } from "lucide-react"
import * as React from "react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { authenticatorCopy, useAuthenticatorLabel } from "@/lib/authenticator"
import { repinConnector } from "@/lib/connector-repin"
import { displayName, type DriftedConnector } from "@/lib/connectors"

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

/** The tools that changed on a connector the gate turned off for drift, and the signed re-pin. */
export function DriftReview({
  connector,
  onRepinned,
}: {
  connector: DriftedConnector
  onRepinned: () => void
}) {
  return (
    <section
      aria-label={`Manifest drift, ${displayName(connector.name)}`}
      className="flex flex-col gap-1"
    >
      <span className="text-xs text-muted-foreground">Manifest drift</span>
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
  )
}
