"use client"

import { ServerOff, WifiOff } from "lucide-react"
import * as React from "react"

import { Button } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { useAdmin } from "@/components/admin-step-up"
import { ConnectionGraph } from "@/components/connection-graph"
import { ConnectionPanel } from "@/components/connection-panel"
import {
  NoticeLine,
  type ConnectorActions,
  type Notice,
} from "@/components/connector-sign-in"
import { UnlockedFor } from "@/components/settings-parts"
import { useOpenThing, type ThingSize } from "@/components/things/context"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import {
  changeBridgePin,
  connectNoCredential,
  landingMessage,
  prepareGoogle,
  readGoogleLanding,
  removeConnector,
  removeCopy,
  removeFailure,
  sealBridgePassword,
  sealSimpleFin,
  startGoogle,
  type SecretResult,
} from "@/lib/admin/connectors"
import { MAC_OFFLINE, macOffline } from "@/lib/connector-problem"
import {
  connectionsChanged,
  connectionsFrom,
  firstChosen,
  onConnectionsChanged,
  shortList,
  type ConnectionsData,
} from "@/lib/connections"
import {
  displayName,
  formatDateTime,
  loadConnectors,
  loadSyncStatus,
  sessionNotice,
} from "@/lib/connectors"
import { loadDrive } from "@/lib/proton-drive"
import { loadPass } from "@/lib/password-manager"
import { loadFileRoots } from "@/lib/settings"
import type { ThingParams } from "@/lib/things"

/** The most connections a card draws; full size draws every one. */
const CARD_CONNECTIONS = 8

export type ConnectionsState =
  | { status: "loading" }
  | { status: "unreachable" }
  | { status: "error" }
  | { status: "ready"; data: ConnectionsData }

async function readConnections(
  signal: AbortSignal
): Promise<ConnectionsState | { status: "unauthenticated" }> {
  const [gate, sync, roots, pass, drive] = await Promise.all([
    loadConnectors(signal),
    loadSyncStatus(signal),
    loadFileRoots(signal),
    loadPass(signal),
    loadDrive(signal),
  ])
  if (gate.status === "offline") return { status: "unreachable" }
  if (gate.status !== "ready") return { status: gate.status }
  return {
    status: "ready",
    data: {
      gate,
      sync,
      roots: roots.status === "ready" ? roots.value.roots : null,
      pass,
      drive,
    },
  }
}

/** Reads every connection, again on return and whenever something about them was signed. */
function useConnections(): { state: ConnectionsState; retry: () => void } {
  const { sessionEnded } = useAdmin()
  const [state, setState] = React.useState<ConnectionsState>({
    status: "loading",
  })
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    void readConnections(controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return
        if (next.status === "unauthenticated") sessionEnded()
        else setState(keepShown<ConnectionsState>(next))
      },
      () => {
        if (!controller.signal.aborted)
          setState(keepShown<ConnectionsState>({ status: "error" }))
      }
    )
    return () => controller.abort()
  }, [attempt, sessionEnded])
  const reload = React.useCallback(() => setAttempt((n) => n + 1), [])
  useRefreshOnReturn(reload)
  React.useEffect(() => onConnectionsChanged(reload), [reload])
  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    reload()
  }, [reload])
  return { state, retry }
}

/** Wires what the panels can do to the gate, through the passkey prompts. */
function useConnectorActions(
  navigate: (url: string) => void,
  setNotice: (notice: Notice) => void
): ConnectorActions {
  const { signed, tapped } = useAdmin()
  return React.useMemo(() => {
    const told = async (result: Promise<SecretResult>) => {
      const outcome = await result
      if (outcome.kind === "sealed") connectionsChanged()
      return outcome
    }
    return {
      repinned: connectionsChanged,
      sealBridge: (pin, read) => told(sealBridgePassword(signed, pin, read)),
      changePin: (pin) => told(changeBridgePin(signed, pin)),
      sealSimpleFin: (read) => told(sealSimpleFin(signed, read)),
      prepareGoogle,
      startGoogle: (target, prepared, read) =>
        startGoogle(signed, target, prepared, read, navigate),
      connect: async (id) => {
        const result = await connectNoCredential(signed, id)
        if (result.kind === "connected") connectionsChanged()
        return result
      },
      remove: (id) => {
        void (async () => {
          const { button: action, fields } = removeCopy(id)
          const outcome = await tapped({ action, fields }, () =>
            removeConnector(id)
          )
          if (outcome.kind === "ok") {
            setNotice({ role: "status", text: `${displayName(id)} removed.` })
            connectionsChanged()
          } else if (outcome.kind !== "cancelled" && outcome.kind !== "expired")
            setNotice({
              role: "alert",
              text: `Could not remove ${displayName(id)}: ${removeFailure(outcome)}.`,
            })
        })()
      },
    }
  }, [signed, tapped, navigate, setNotice])
}

const LANDING_PARAMS = ["google", "connected", "error"] as const

// The landing already told on this page. A new one always comes with a new page, from Google.
let toldLanding = ""

/** The result of a Google sign-in the owner just came back from. It is told once, on one card. */
function useLanding(params: ThingParams): Notice | null {
  const key = LANDING_PARAMS.map((name) => params[name] ?? "").join("|")
  const [notice] = React.useState<Notice | null>(() => {
    const landing = readGoogleLanding(params)
    return landing === null || toldLanding === key
      ? null
      : {
          role: landing.kind === "connected" ? "status" : "alert",
          text: landingMessage(landing),
        }
  })
  React.useEffect(() => {
    if (notice === null) return
    toldLanding = key
    // Reloading the page must not tell it again.
    const url = new URL(window.location.href)
    for (const name of LANDING_PARAMS) url.searchParams.delete(name)
    window.history.replaceState(window.history.state, "", url)
  }, [notice, key])
  return notice
}

/** The connection the owner came for: the one named, or the one Google just answered for. */
function askedFor(params: ThingParams): string | undefined {
  if (params["connector"] !== undefined) return params["connector"]
  return params["google"] === "gmail-read" ? "gmail" : params["google"]
}

const FOLDERS_SAVED: Notice = {
  role: "status",
  text: "Allowed folders updated.",
}

/** What the connections look like in a state; no fetching here. */
export function ConnectionsBody({
  state,
  notice,
  actions,
  size,
  asked,
  only,
  today,
  onRetry,
}: {
  state: ConnectionsState
  notice: Notice | null
  actions: ConnectorActions
  size: ThingSize
  /** The connection to open at; what most needs the owner without it. */
  asked?: string | undefined
  /** Shows this one connection and no graph. */
  only?: string | undefined
  /** The day the password manager token's expiry is measured from. */
  today: Date
  onRetry: () => void
}) {
  const open = useOpenThing()
  const [picked, setPicked] = React.useState<string | undefined>()
  if (state.status === "loading")
    return (
      <div className="flex flex-col gap-3">
        <p role="status" className="sr-only">
          Loading connections…
        </p>
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    )
  if (state.status !== "ready")
    return (
      <div className="flex flex-col gap-3">
        <p role="alert" className="flex items-center gap-2 text-sm">
          {state.status === "unreachable" ? (
            <ServerOff aria-hidden className="size-4 shrink-0" />
          ) : null}
          {state.status === "unreachable"
            ? "The Mac did not answer, so the connections cannot be shown."
            : "Could not read the connections from the gate."}
        </p>
        <Button
          variant="outline"
          className="min-h-11 self-start"
          onClick={onRetry}
        >
          Try again
        </Button>
      </div>
    )

  const { data } = state
  const { connectors, asOf } = data.gate
  const all = connectionsFrom(data, today)
  const chosen = only ?? firstChosen(all, picked ?? asked)
  const connection = all.find(({ id }) => id === chosen)
  const shown = size === "full" ? all : shortList(all, chosen, CARD_CONNECTIONS)
  const hidden = all.length - shown.length
  const session = sessionNotice(connectors)
  return (
    <div className="@container flex flex-col gap-4">
      {macOffline(connectors) ? (
        <p
          role="status"
          data-slot="offline-notice"
          className="flex items-center gap-2 text-sm"
        >
          <WifiOff aria-hidden className="size-4 shrink-0" />
          {MAC_OFFLINE}
        </p>
      ) : null}
      {session === null ? null : (
        <p role="status" data-slot="session-notice" className="text-sm">
          {session}
        </p>
      )}
      <NoticeLine notice={notice} />
      <div className="grid gap-4 @4xl:grid-cols-2 @4xl:gap-8">
        {only === undefined ? (
          <div className="flex flex-col gap-2">
            <p role="status" className="sr-only" data-slot="count">
              {`${all.filter(({ mark }) => mark !== "none").length} of ${all.length} connected`}
            </p>
            <ConnectionGraph
              connections={shown}
              chosen={chosen}
              onChoose={setPicked}
            />
            {hidden > 0 ? (
              <Button
                variant="link"
                className="min-h-11 self-start px-0"
                onClick={() => open("connections", {}, { full: true })}
              >
                {hidden} more
              </Button>
            ) : null}
            {size === "full" && asOf !== undefined ? (
              <p className="text-xs text-muted-foreground">
                As of {formatDateTime(asOf)}
              </p>
            ) : null}
          </div>
        ) : null}
        {connection === undefined ? null : (
          <div
            className={
              only === undefined
                ? "border-t pt-3 @4xl:border-t-0 @4xl:pt-0"
                : undefined
            }
          >
            <ConnectionPanel
              key={connection.id}
              connection={connection}
              data={data}
              actions={actions}
              full={size === "full"}
            />
          </div>
        )}
      </div>
    </div>
  )
}

const toGoogle = (url: string) => window.location.assign(url)

/** Every connection in one card, or `only` one of them. Needs an AdminProvider around it. */
export function ConnectionsView({
  params,
  size,
  only,
  navigate = toGoogle,
}: {
  params: ThingParams
  size: ThingSize
  only?: string
  /** Where Google's consent address goes; the browser's location by default. */
  navigate?: (url: string) => void
}) {
  const { state, retry } = useConnections()
  const landing = useLanding(params)
  const [notice, setNotice] = React.useState<Notice | null>(null)
  const actions = useConnectorActions(navigate, setNotice)
  const [today] = React.useState(() => new Date())
  return (
    <>
      {size === "full" ? <UnlockedFor /> : null}
      <ConnectionsBody
        state={state}
        notice={
          notice ??
          landing ??
          (params["saved"] === "folders" ? FOLDERS_SAVED : null)
        }
        actions={actions}
        size={size}
        asked={askedFor(params)}
        only={only}
        today={today}
        onRetry={retry}
      />
    </>
  )
}
