"use client"

import * as React from "react"
import { Bell } from "lucide-react"
import { useTheme } from "next-themes"

import { Button } from "@eido/ui/components/button"
import { Kbd, KbdGroup } from "@eido/ui/components/kbd"
import { TooltipProvider } from "@eido/ui/components/tooltip"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { InfoTip } from "@/components/info-tip"
import {
  Group,
  LoadProblem,
  OpenFull,
  UNREACHABLE,
} from "@/components/settings-parts"
import type { ThingSize } from "@/components/things/context"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  browserPushDevice,
  loadPushStatus,
  sendTestAlert,
  subscribePush,
  unsubscribePush,
  type PushDevice,
  type PushStatus,
} from "@/lib/push"
import { legendGroups } from "@/lib/shortcuts"

const toUnlock = () =>
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )

const subscribeNever = () => () => undefined

const THEMES = [
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" },
  { value: "system", label: "System" },
] as const

/** The theme, saved on this device only. */
function LookRow() {
  const { theme, setTheme } = useTheme()
  const mounted = React.useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false
  )
  return (
    <div className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
      <span className="flex-1 font-medium">Look</span>
      <div role="radiogroup" aria-label="Look" className="flex gap-1">
        {THEMES.map(({ value, label }) => {
          const checked = mounted && theme === value
          return (
            <Button
              key={value}
              type="button"
              role="radio"
              aria-checked={checked}
              variant={checked ? "secondary" : "ghost"}
              className="min-h-11"
              onClick={() => setTheme(value)}
            >
              {label}
            </Button>
          )
        })}
      </div>
    </div>
  )
}

const PUSH_STATUS_LABELS = {
  subscribed: "On",
  unsubscribed: "Off",
  denied: "Blocked in browser settings",
  install: "Add to Home Screen first",
  unsupported: "Not supported in this browser",
} as const satisfies Record<
  Exclude<PushStatus["status"], "offline" | "error" | "unauthenticated">,
  string
>

/** What a test alert came to. */
function testLine(accepted: number): string {
  if (accepted === 0) return "No device could be reached."
  return accepted === 1
    ? "Test alert sent."
    : `Test alert sent to ${accepted} devices.`
}

function NotificationsSection({ device }: { device?: PushDevice }) {
  const [push] = React.useState(() => device ?? browserPushDevice())
  const [status, setStatus] = React.useState<PushStatus | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  const [busy, setBusy] = React.useState(false)
  const [problem, setProblem] = React.useState<string | null>(null)
  const [tested, setTested] = React.useState<string | null>(null)

  React.useEffect(() => {
    let live = true
    void loadPushStatus(push).then((next) => {
      if (!live) return
      if (next.status === "unauthenticated") toUnlock()
      else
        setStatus((current) =>
          current === null ? next : keepShown<PushStatus>(next)(current)
        )
    })
    return () => {
      live = false
    }
  }, [push, attempt])
  const refresh = () => setAttempt((n) => n + 1)
  // The permission and passkey sheets give focus back as they close, mid-change.
  useRefreshOnReturn(refresh, { paused: busy })
  const tellOthers = useSettingsChanged(refresh)

  const retry = () => {
    setStatus(null)
    setProblem(null)
    refresh()
  }

  const toggle = () => {
    if (status === null || busy) return
    setBusy(true)
    setProblem(null)
    setTested(null)
    const run =
      status.status === "subscribed"
        ? unsubscribePush(push, status.id)
        : subscribePush(push)
    void run.then((result) => {
      if (result.ok) {
        setStatus(result.value)
        tellOthers()
      } else if ("expired" in result) toUnlock()
      else setProblem(result.message)
      setBusy(false)
    })
  }

  const test = () => {
    setBusy(true)
    setProblem(null)
    setTested(null)
    void sendTestAlert().then((result) => {
      if (result.ok) setTested(testLine(result.value))
      else if ("expired" in result) toUnlock()
      else setProblem(result.message)
      setBusy(false)
    })
  }

  const ready =
    status?.status === "subscribed" || status?.status === "unsubscribed"
  if (status?.status === "offline" || status?.status === "error")
    return (
      <LoadProblem
        message={
          status.status === "offline"
            ? UNREACHABLE
            : "Could not read whether alerts are on."
        }
        onRetry={retry}
      />
    )
  return (
    <div>
      <ThingRow
        title={
          <span className="flex items-center gap-1">
            Alerts on this device
            <InfoTip label="About alerts">
              When something waits for you, a step did not run, a connection
              stops or a recovery starts. An alert never says what it is about.
            </InfoTip>
          </span>
        }
        detail={
          <span role="status">
            {status === null || status.status === "unauthenticated"
              ? ""
              : PUSH_STATUS_LABELS[status.status]}
          </span>
        }
      >
        {ready ? (
          <ConfirmButton
            strength={status.status === "subscribed" ? "tap" : "passkey"}
            action={
              status.status === "subscribed"
                ? "Turn alerts off"
                : "Turn alerts on"
            }
            variant="outline"
            busy={busy}
            className="min-h-11"
            onConfirm={toggle}
          />
        ) : null}
      </ThingRow>
      {status?.status === "subscribed" ? (
        <div className="flex flex-wrap items-center gap-3 pb-2">
          <Button
            variant="outline"
            className="min-h-11"
            disabled={busy}
            onClick={test}
          >
            <Bell aria-hidden />
            Send a test alert
          </Button>
          <span
            role="status"
            data-slot="test-alert"
            className="text-sm text-muted-foreground"
          >
            {tested}
          </span>
        </div>
      ) : null}
      {problem === null ? null : (
        <p role="alert" className="pb-2 text-sm text-destructive">
          {problem}
        </p>
      )}
    </div>
  )
}

type Shortcut = ReturnType<typeof legendGroups>[number]["items"][number]

function Shortcuts({ items }: { items: readonly Shortcut[] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-sm">
      {items.map((item) => (
        <React.Fragment key={item.label}>
          <dt>
            <KbdGroup>
              {item.keys.map((key) => (
                <Kbd key={key}>{key}</Kbd>
              ))}
            </KbdGroup>
          </dt>
          <dd>{item.label}</dd>
        </React.Fragment>
      ))}
    </dl>
  )
}

/** How many shortcuts the card lists itself. */
const CARD_SHORTCUTS = 4

/** The look, alerts and shortcuts of this device. */
function SettingsView({
  size = "full",
  pushDevice,
}: {
  size?: ThingSize
  pushDevice?: PushDevice
}) {
  const groups = legendGroups()
  const device = (
    <ThingRows>
      <li>
        <LookRow />
      </li>
      <li>
        <NotificationsSection device={pushDevice} />
      </li>
    </ThingRows>
  )
  if (size === "card") {
    const all = groups.flatMap((group) => group.items)
    return (
      <TooltipProvider>
        <div className="flex flex-col gap-3">
          {device}
          <Shortcuts items={all.slice(0, CARD_SHORTCUTS)} />
          <OpenFull kind="look">
            {all.length - CARD_SHORTCUTS} more shortcuts
          </OpenFull>
        </div>
      </TooltipProvider>
    )
  }
  return (
    <TooltipProvider>
      <div className="@container">
        <div className="grid items-start gap-8 @2xl:grid-cols-2">
          <Group title="This device">{device}</Group>
          <div className="flex min-w-0 flex-col gap-6">
            {groups.map((group) => (
              <Group key={group.title} title={group.title}>
                <Shortcuts items={group.items} />
              </Group>
            ))}
          </div>
        </div>
      </div>
    </TooltipProvider>
  )
}

export { NotificationsSection, SettingsView }
