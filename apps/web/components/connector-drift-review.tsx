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
  shown,
  onRepinned,
}: {
  connector: string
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

const ONLY_WORDS =
  "Nothing in what it may do. Only its version or description is new."

/** Each line that an approval would add or take away, and the one approval of exactly those. */
function SetupChanges({
  title,
  label,
  none,
  drift,
  ...action
}: {
  title: string
  label: string
  /** Said where no line differs. */
  none: string
} & React.ComponentProps<typeof RepinAction>) {
  return (
    <section aria-label={label} className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{title}</span>
      {drift.added.length + drift.removed.length === 0 ? (
        <p className="text-sm">{none}</p>
      ) : (
        <ul className="flex flex-col gap-0.5 font-mono text-xs break-all">
          {drift.added.map((line) => (
            <li key={`added-${line}`}>
              <span aria-label="Added">+</span> <Exact>{line}</Exact>
            </li>
          ))}
          {drift.removed.map((line) => (
            <li key={`removed-${line}`}>
              <span aria-label="Removed">-</span> <Exact>{line}</Exact>
            </li>
          ))}
        </ul>
      )}
      <RepinAction drift={drift} {...action} />
    </section>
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
  return (
    <SetupChanges
      title="What changed"
      label={`What changed, ${displayName(connector.name)}`}
      connector={connector.name}
      drift={update ?? drift}
      none={
        update === undefined ? "eido can’t say what changed yet." : ONLY_WORDS
      }
      shown={update?.manifestHash}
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
    <SetupChanges
      title="What would change"
      label={`New setup, ${displayName(connector.name)}`}
      connector={connector.name}
      drift={connector.update}
      none={ONLY_WORDS}
      shown={connector.update.manifestHash}
      onRepinned={onRepinned}
    />
  )
}
