"use client"

import * as React from "react"

import { ConfirmButton } from "@/components/confirm/confirm-button"
import { Exact } from "@/components/exact"
import { Dot } from "@/components/things/marks"
import { ProblemLine } from "@/components/trace-lines"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { authenticatorCopy, useAuthenticatorLabel } from "@/lib/authenticator"
import { repinConnector, type ListedUpdate } from "@/lib/connector-repin"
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
  update,
  onRepinned,
}: {
  connector: string
  /** Everything listed above the button, and the manifest it is true of: only that one is signed. */
  update: ListedUpdate
  onRepinned: () => void
}) {
  const copy = authenticatorCopy(useAuthenticatorLabel())
  const [state, setState] = React.useState<RepinState>({ status: "idle" })
  const signing = state.status === "signing"

  async function start() {
    setState({ status: "signing" })
    const outcome = await repinConnector(connector, update)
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
    if (outcome.stale) onRepinned()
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
        <ProblemLine>{state.message}</ProblemLine>
      ) : null}
    </div>
  )
}

function Lines({
  label,
  sign,
  lines,
  opens = false,
}: {
  label: string
  sign: "+" | "-"
  lines: readonly string[]
  /** What the signature opens: it waits for the owner, so it has that mark. */
  opens?: boolean
}) {
  const id = React.useId()
  if (lines.length === 0) return null
  return (
    <div className="flex flex-col gap-1">
      <p id={id} className="flex items-center gap-2 text-sm font-medium">
        {opens ? <Dot mark="waits" /> : null}
        {label}
      </p>
      <ul
        aria-labelledby={id}
        className="flex flex-col gap-0.5 font-mono text-xs [overflow-wrap:anywhere]"
      >
        {lines.map((line) => (
          <li key={line}>
            <span aria-hidden>{sign}</span> <Exact>{line}</Exact>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Everything that comes and goes, and the one approval of exactly that. */
function Changes({
  title,
  label,
  ...action
}: {
  title: string
  label: string
} & React.ComponentProps<typeof RepinAction>) {
  const { added, removed } = action.update
  return (
    <section aria-label={label} className="flex flex-col gap-2">
      <span className="text-xs text-muted-foreground">{title}</span>
      {/* A changed limit is a new line here and an old one below: whether it is wider is not told. */}
      <Lines label="Opens" sign="+" lines={added} opens />
      <Lines label="Takes away" sign="-" lines={removed} />
      {added.length + removed.length === 0 ? (
        <p className="text-sm">Nothing it may do changes, only its version.</p>
      ) : null}
      <RepinAction {...action} />
    </section>
  )
}

/** What changed on a connector the gate turned off for it, and the signed re-pin. */
export function DriftReview({
  connector,
  onRepinned,
}: {
  connector: DriftedConnector
  onRepinned: () => void
}) {
  const { name, drift, update } = connector
  const label = `What changed, ${displayName(name)}`
  if (update !== undefined)
    return (
      <Changes
        title="What changed"
        label={label}
        connector={name}
        update={update}
        onRepinned={onRepinned}
      />
    )
  // Only the tools' names are known, so there is nothing whole to show and nothing to sign.
  return (
    <section aria-label={label} className="flex flex-col gap-2">
      <Lines label="New tools" sign="+" lines={drift.added} />
      <Lines label="Tools that are gone" sign="-" lines={drift.removed} />
      <p className="text-sm">
        eido has no setup that fits this yet, so there is nothing to approve.
      </p>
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
  return (
    <Changes
      title="What would change"
      label={`New setup, ${displayName(connector.name)}`}
      connector={connector.name}
      update={connector.update}
      onRepinned={onRepinned}
    />
  )
}
