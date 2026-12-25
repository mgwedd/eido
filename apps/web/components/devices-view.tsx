"use client"

import * as React from "react"
import { ChevronRight } from "lucide-react"

import type { GateRecoveryWindow } from "@eido/schemas"

import { Button } from "@eido/ui/components/button"
import { useAdmin } from "@/components/admin-step-up"
import { ReadProblem } from "@/components/day-section"
import { day, PasskeyManager } from "@/components/passkey-manager"
import {
  Group,
  LoadingRows,
  OpenFull,
  UNREACHABLE,
} from "@/components/settings-parts"
import { useOpenThing, type ThingSize } from "@/components/things/context"
import { Dot, ThingRow, ThingRows } from "@/components/things/marks"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { loadCredentialStatus } from "@/lib/auth/unlock"
import {
  browserPushDevice,
  loadPushTargets,
  unsubscribePush,
  type PushDevice,
  type PushTarget,
  type PushTargets,
} from "@/lib/push"
import { formatMaturesIn, recoveryPhase } from "@/lib/recovery"
import {
  isRevoked,
  loadPasskeys,
  type Passkey,
  type SectionLoad,
} from "@/lib/settings"

type DevicesData = {
  passkeys: SectionLoad<Passkey[]>
  alerts: PushTargets
  /** The recovery someone started, null for none, undefined when it could not be read. */
  recovery: GateRecoveryWindow | null | undefined
  /** When it was read, which a recovery is measured from. */
  at: number
}

/** How many keys the card lists itself. */
const CARD_KEYS = 4

const failed = (load: { status: string }) => load.status !== "ready"

/** What was read, with anything that failed this time as it was read before. */
function merge(before: DevicesData | null, next: DevicesData): DevicesData {
  if (before === null) return next
  return {
    passkeys: failed(next.passkeys) ? before.passkeys : next.passkeys,
    alerts: failed(next.alerts) ? before.alerts : next.alerts,
    recovery: next.recovery === undefined ? before.recovery : next.recovery,
    at: next.at,
  }
}

function useDevices(sessionEnded: () => void) {
  const [data, setData] = React.useState<DevicesData | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  const ended = React.useRef(sessionEnded)
  React.useEffect(() => {
    ended.current = sessionEnded
  })
  React.useEffect(() => {
    const controller = new AbortController()
    void Promise.all([
      loadPasskeys(controller.signal),
      loadPushTargets(),
      loadCredentialStatus(controller.signal),
    ]).then(([passkeys, alerts, credential]) => {
      if (controller.signal.aborted) return
      if (
        passkeys.status === "unauthenticated" ||
        alerts.status === "unauthenticated"
      ) {
        ended.current()
        return
      }
      setData((before) =>
        merge(before, {
          passkeys:
            passkeys.status === "ready"
              ? { status: "ready", value: passkeys.value.passkeys }
              : passkeys,
          alerts,
          recovery: credential.ok
            ? (credential.status.recovery ?? null)
            : undefined,
          at: Date.now(),
        })
      )
    })
    return () => controller.abort()
  }, [attempt])
  const refresh = React.useCallback(() => setAttempt((n) => n + 1), [])
  return { data, setData, refresh }
}

function RecoveryRow({
  recovery,
  now,
}: {
  recovery: DevicesData["recovery"]
  now: number
}) {
  const open = useOpenThing()
  const pending = pendingRecovery(recovery, now)
  return (
    <ThingRow
      mark={<Dot mark={pending === null ? "past" : "stopped"} />}
      title={pending === null ? "Recovery" : "Someone started a recovery"}
      detail={
        <span role="status">
          {recovery === undefined
            ? "Could not be checked"
            : pending === null
              ? "None is under way"
              : recoveryPhase(pending, now) === "matured"
                ? "It can be finished now"
                : `It can be finished in ${formatMaturesIn(pending, now)}`}
        </span>
      }
    >
      <Button
        variant="outline"
        className="min-h-11"
        aria-label="Open recovery"
        onClick={() => open("recovery")}
      >
        Open
        <ChevronRight aria-hidden />
      </Button>
    </ThingRow>
  )
}

function pendingRecovery(
  recovery: DevicesData["recovery"],
  now: number
): GateRecoveryWindow | null {
  return recovery && recoveryPhase(recovery, now) !== "expired"
    ? recovery
    : null
}

/** The gate sends alerts through Apple alone (WEB_PUSH_HOSTS), so every other target is one of these. */
const OTHER_DEVICE = "Another iPhone, iPad or Mac"

const stopLabel = ({ here, addedAt }: PushTarget): string =>
  here
    ? "Stop alerts on this device"
    : `Stop alerts on another device${addedAt === undefined ? "" : `, added ${day(addedAt)}`}`

/** The browsers alerts go to, each with a way to stop them, such as for a phone that is gone. */
function AlertTargets({
  load,
  device,
  onChanged,
  onExpired,
}: {
  load: PushTargets
  device: PushDevice
  onChanged: () => void
  onExpired: () => void
}) {
  const [busy, setBusy] = React.useState(false)
  const [problem, setProblem] = React.useState<string | null>(null)
  if (load.status !== "ready")
    return (
      <p role="alert" className="text-sm">
        {load.status === "offline"
          ? UNREACHABLE
          : "Could not read where alerts go."}
      </p>
    )

  const stop = async (target: PushTarget) => {
    setBusy(true)
    setProblem(null)
    const result = await unsubscribePush(target.here ? device : null, target.id)
    setBusy(false)
    if (result.ok) onChanged()
    else if ("expired" in result) onExpired()
    else setProblem(result.message)
  }

  return (
    <>
      {load.targets.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          No browser gets alerts.
        </p>
      ) : (
        <ThingRows aria-label="Browsers that get alerts">
          {load.targets.map((target) => (
            <li key={target.id}>
              <ThingRow
                mark={<Dot mark="so" />}
                title={target.here ? "This device" : OTHER_DEVICE}
                detail={
                  target.addedAt === undefined ? undefined : (
                    <>
                      Added{" "}
                      <time dateTime={target.addedAt}>
                        {day(target.addedAt)}
                      </time>
                    </>
                  )
                }
              >
                <Button
                  variant="outline"
                  className="min-h-11"
                  disabled={busy}
                  aria-label={stopLabel(target)}
                  onClick={() => void stop(target)}
                >
                  Stop
                </Button>
              </ThingRow>
            </li>
          ))}
        </ThingRows>
      )}
      {problem === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
    </>
  )
}

function Keys({
  load,
  size,
  onRetry,
  onPasskeys,
}: {
  load: DevicesData["passkeys"]
  size: ThingSize
  onRetry: () => void
  onPasskeys: (passkeys: Passkey[]) => void
}) {
  if (load.status !== "ready")
    return (
      <ReadProblem
        text={
          load.status === "offline"
            ? UNREACHABLE
            : "Your passkeys could not be read."
        }
        onRetry={onRetry}
      />
    )
  const live = load.value.filter((passkey) => !isRevoked(passkey))
  const shown =
    size === "card"
      ? [...live]
          .sort((a, b) => Number(b.current) - Number(a.current))
          .slice(0, CARD_KEYS)
      : [...live, ...load.value.filter(isRevoked)]
  return (
    <PasskeyManager
      passkeys={load.value}
      shown={shown}
      onPasskeys={onPasskeys}
    />
  )
}

/** What opens eido and where it reaches the owner: passkeys, alerts per browser, and recovery. */
function DevicesView({
  size = "full",
  pushDevice,
}: {
  size?: ThingSize
  pushDevice?: PushDevice
}) {
  const { sessionEnded } = useAdmin()
  const [device] = React.useState(() => pushDevice ?? browserPushDevice())
  const { data, setData, refresh } = useDevices(sessionEnded)
  useRefreshOnReturn(refresh)
  const tellOthers = useSettingsChanged(refresh)

  if (data === null)
    return <LoadingRows label="Loading your passkeys and devices…" count={3} />

  const keys = (
    <Keys
      load={data.passkeys}
      size={size}
      onRetry={() => {
        setData(null)
        refresh()
      }}
      onPasskeys={(value) => {
        setData((current) =>
          current === null
            ? current
            : { ...current, passkeys: { status: "ready", value } }
        )
        tellOthers()
      }}
    />
  )
  const recovery = <RecoveryRow recovery={data.recovery} now={data.at} />
  if (size === "card") {
    const hidden =
      data.passkeys.status === "ready"
        ? data.passkeys.value.filter((passkey) => !isRevoked(passkey)).length -
          CARD_KEYS
        : 0
    return (
      <div className="flex flex-col gap-3">
        {pendingRecovery(data.recovery, data.at) === null ? null : recovery}
        {keys}
        <OpenFull kind="devices">
          {hidden > 0
            ? `${hidden} more, alerts and recovery`
            : "Alerts, recovery and revoked keys"}
        </OpenFull>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-8">
      {keys}
      <Group title="Alerts go to">
        <AlertTargets
          load={data.alerts}
          device={device}
          onExpired={sessionEnded}
          onChanged={() => {
            refresh()
            tellOthers()
          }}
        />
      </Group>
      <Group title="If you lose your passkeys">{recovery}</Group>
    </div>
  )
}

export { DevicesView }
