"use client"

import { TriangleAlert } from "lucide-react"
import * as React from "react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { Exact } from "@/components/exact"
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
  action = "Re-pin",
  shown,
  onRepinned,
}: {
  connector: string
  action?: string
  /** The hash of the manifest that `drift` lists line by line (manifestFacts); only it is signed. */
  shown?: string | undefined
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
        action={action}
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

/** Each line that a signature would add or take away, as the gate wrote it. */
function Changes({
  added,
  removed,
}: {
  added: readonly string[]
  removed: readonly string[]
}) {
  return (
    <ul className="flex flex-col gap-0.5 font-mono text-xs break-all">
      {added.map((line) => (
        <li key={`added-${line}`}>
          <span aria-label="Added">+</span> <Exact>{line}</Exact>
        </li>
      ))}
      {removed.map((line) => (
        <li key={`removed-${line}`}>
          <span aria-label="Removed">-</span> <Exact>{line}</Exact>
        </li>
      ))}
    </ul>
  )
}

/**
 * What changed on a connector the gate turned off for drift, and the signed re-pin. Where eido has
 * the new setup, all of what differs is listed and only that setup is signed. Until then only the
 * names of the tools are known, and the gate has nothing to sign.
 */
export function DriftReview({
  connector,
  onRepinned,
}: {
  connector: DriftedConnector
  onRepinned: () => void
}) {
  const { drift, update } = connector
  const change = update ?? drift
  return (
    <section
      aria-label={`What changed, ${displayName(connector.name)}`}
      className="flex flex-col gap-1"
    >
      <span className="text-xs text-muted-foreground">What changed</span>
      {change.added.length + change.removed.length > 0 ? (
        <Changes added={change.added} removed={change.removed} />
      ) : (
        <p className="text-sm">
          {update === undefined
            ? "eido can’t say what changed yet."
            : "Nothing in what it may do. Only its version or description is new."}
        </p>
      )}
      <RepinAction
        connector={connector.name}
        drift={change}
        shown={update?.manifestHash}
        onRepinned={onRepinned}
      />
    </section>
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
  const { added, removed } = connector.update
  return (
    <section
      aria-label={`New setup, ${displayName(connector.name)}`}
      className="flex flex-col gap-1"
    >
      <span className="text-xs text-muted-foreground">What would change</span>
      <Changes added={added} removed={removed} />
      <RepinAction
        connector={connector.name}
        drift={connector.update}
        action="Approve"
        shown={connector.update.manifestHash}
        onRepinned={onRepinned}
      />
    </section>
  )
}
