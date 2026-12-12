"use client"

import {
  ChevronRight,
  Clock,
  Loader2,
  RefreshCw,
  Shield,
  UserRound,
  WifiOff,
} from "lucide-react"
import Link from "next/link"
import { useTheme } from "next-themes"
import * as React from "react"

import type { GateRecoveryWindow } from "@eido/schemas"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@eido/ui/components/select"
import { Skeleton } from "@eido/ui/components/skeleton"
import {
  SettingsSectionSkeleton,
  SimpleFinRowsSkeleton,
} from "@/components/skeletons"
import { Switch } from "@eido/ui/components/switch"
import { TooltipProvider } from "@eido/ui/components/tooltip"
import { InfoTip } from "@/components/info-tip"
import { expiredUnlockUrl, loadCredentialStatus } from "@/lib/auth/unlock"
import { formatDateTime } from "@/lib/connectors"
import { formatMaturesIn, recoveryPhase } from "@/lib/recovery"
import {
  browserPushDevice,
  loadPushStatus,
  subscribePush,
  unsubscribePush,
  type PushDevice,
  type PushStatus,
} from "@/lib/push"
import {
  aboutInfo,
  chainReason,
  chainSummary,
  folderCount,
  isRevoked,
  loadAuditChain,
  loadBackupStatus,
  loadFileRoots,
  loadPasskeys,
  loadPermissions,
  reasonLabel,
  shortFingerprint,
  TIER_LABELS,
  type AboutInfo,
  type BackupStatus,
  type ChainStatus,
  type FileRoots,
  type Passkey,
  type PermissionList,
  type SectionLoad,
} from "@/lib/settings"
import {
  balanceLine,
  loadSimpleFinAccounts,
  saveErrorMessage,
  saveSimpleFinEntity,
  unassignedSummary,
  type EntityOption,
  type SimpleFinAccount,
  type SimpleFinAccountsLoad,
} from "@/lib/simplefin-accounts"
import {
  budgetSpent,
  dailyLimitMessage,
  loadSimpleFinHealth,
  REQUEST_FAILED_MESSAGE,
  runSimpleFinSync,
  SYNC_FAILED_MESSAGE,
  SYNC_OFFLINE_LINE,
  SYNCING_MESSAGE,
  syncedMessage,
  syncLine,
  UNAVAILABLE_MESSAGE,
  type SimpleFinHealthLoad,
  type SimpleFinSyncOutcome,
} from "@/lib/simplefin-sync"

type Settled<T> = Exclude<SectionLoad<T>, { status: "unauthenticated" }>

/** The pending recovery from the gate's status, or none; `unavailable` when the status could not be read. */
type RecoveryLoad =
  | { status: "ready"; value: GateRecoveryWindow | null }
  | { status: "unavailable" }

type SettingsData = {
  recovery: RecoveryLoad
  passkeys: Settled<Passkey[]>
  permissions: Settled<PermissionList>
  backup: Settled<BackupStatus>
  chain: Settled<ChainStatus>
  fileRoots: Settled<FileRoots>
}

type SettingsState =
  { status: "loading" } | ({ status: "loaded" } & SettingsData)

function useSettings(): { state: SettingsState; retry: () => void } {
  const [state, setState] = React.useState<SettingsState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    const controller = new AbortController()
    void Promise.all([
      loadPasskeys(controller.signal),
      loadPermissions(controller.signal),
      loadBackupStatus(controller.signal),
      loadAuditChain(controller.signal),
      loadFileRoots(controller.signal),
      loadCredentialStatus(controller.signal),
    ]).then(([passkeys, permissions, backup, chain, fileRoots, credential]) => {
      if (controller.signal.aborted) return
      if (
        passkeys.status === "unauthenticated" ||
        permissions.status === "unauthenticated" ||
        backup.status === "unauthenticated" ||
        chain.status === "unauthenticated" ||
        fileRoots.status === "unauthenticated"
      ) {
        window.location.replace(
          expiredUnlockUrl(window.location.pathname + window.location.search)
        )
        return
      }
      setState({
        status: "loaded",
        recovery: credential.ok
          ? { status: "ready", value: credential.status.recovery ?? null }
          : { status: "unavailable" },
        passkeys:
          passkeys.status === "ready"
            ? { status: "ready", value: passkeys.value.passkeys }
            : passkeys,
        permissions,
        backup,
        chain,
        fileRoots,
      })
    })
    return () => controller.abort()
  }, [attempt])

  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    setAttempt((n) => n + 1)
  }, [])
  return { state, retry }
}

/** How-it-works text: opens on hover, focus or tap; the trigger is a 44px target. */
function Section({
  id,
  title,
  tip,
  anchor,
  children,
}: {
  id: string
  title: string
  tip?: string
  /** The element id a link such as /settings#simplefin scrolls to. */
  anchor?: string
  children: React.ReactNode
}) {
  const headingId = `settings-${id}`
  return (
    <Card id={anchor} role="group" aria-labelledby={headingId}>
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <h2 id={headingId} className="text-base font-semibold">
            {title}
          </h2>
          {tip ? <InfoTip label={`About ${title}`}>{tip}</InfoTip> : null}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">{children}</CardContent>
    </Card>
  )
}

const subscribeNever = () => () => undefined

const THEMES = [
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" },
  { value: "system", label: "System" },
] as const

function AppearanceSection() {
  const { theme, setTheme } = useTheme()
  const mounted = React.useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false
  )
  return (
    <Section
      id="appearance"
      title="Appearance"
      tip="The theme is saved on this device only. Press D anywhere to switch between dark and light."
    >
      <div
        role="radiogroup"
        aria-label="Theme"
        className="grid grid-cols-3 gap-2"
      >
        {THEMES.map(({ value, label }) => {
          const checked = mounted && theme === value
          return (
            <Button
              key={value}
              type="button"
              role="radio"
              aria-checked={checked}
              variant={checked ? "default" : "outline"}
              className="min-h-11"
              onClick={() => setTheme(value)}
            >
              {label}
            </Button>
          )
        })}
      </div>
    </Section>
  )
}

const PUSH_STATUS_LABELS = {
  subscribed: "Subscribed",
  unsubscribed: "Not subscribed",
  denied: "Blocked in browser settings",
  install: "Add to Home Screen first",
  unsupported: "Not supported in this browser",
} as const satisfies Record<
  Exclude<PushStatus["status"], "offline" | "error" | "unauthenticated">,
  string
>

const toUnlock = () =>
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )

function NotificationsSection({ device }: { device?: PushDevice }) {
  const [push] = React.useState(() => device ?? browserPushDevice())
  const [status, setStatus] = React.useState<PushStatus | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  const [busy, setBusy] = React.useState(false)
  const [problem, setProblem] = React.useState<string | null>(null)

  React.useEffect(() => {
    let live = true
    void loadPushStatus(push).then((next) => {
      if (!live) return
      if (next.status === "unauthenticated") toUnlock()
      else setStatus(next)
    })
    return () => {
      live = false
    }
  }, [push, attempt])

  const retry = () => {
    setStatus(null)
    setProblem(null)
    setAttempt((n) => n + 1)
  }

  const toggle = (on: boolean) => {
    if (status === null || busy) return
    setBusy(true)
    setProblem(null)
    const run =
      on || status.status !== "subscribed"
        ? subscribePush(push)
        : unsubscribePush(push, status.id)
    void run.then((result) => {
      if (result.ok) setStatus(result.value)
      else if ("expired" in result) toUnlock()
      else setProblem(result.message)
      setBusy(false)
    })
  }

  const ready =
    status?.status === "subscribed" || status?.status === "unsubscribed"
  const failed =
    status?.status === "offline" || status?.status === "error" ? status : null
  return (
    <Section id="notifications" title="Notifications">
      <div className="flex min-h-11 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col">
          <span className="flex items-center gap-1 text-sm">
            Push on this device
            <InfoTip label="About push on this device">
              Pushes carry only a count of waiting cards.
            </InfoTip>
          </span>
          {failed ? null : (
            <span role="status" className="text-xs text-muted-foreground">
              {status === null ||
              status.status === "offline" ||
              status.status === "error" ||
              status.status === "unauthenticated"
                ? ""
                : PUSH_STATUS_LABELS[status.status]}
            </span>
          )}
        </div>
        <Switch
          aria-label="Push on this device"
          checked={status?.status === "subscribed"}
          disabled={!ready || busy}
          onCheckedChange={toggle}
        />
      </div>
      {failed ? (
        <>
          <SectionError load={failed} what="Push status" />
          <Button
            variant="outline"
            onClick={retry}
            className="min-h-11 self-start"
          >
            Retry
          </Button>
        </>
      ) : problem ? (
        <p role="alert" className="text-sm">
          {problem}
        </p>
      ) : null}
    </Section>
  )
}

function SectionError({
  load,
  what,
}: {
  load: { status: "offline" } | { status: "error" }
  what: string
}) {
  return load.status === "offline" ? (
    <p role="status" className="flex items-center gap-2 text-sm">
      <WifiOff aria-hidden className="size-4 shrink-0" />
      Offline. {what} is not stored on this device.
    </p>
  ) : (
    <p role="alert" className="text-sm">
      Could not read {what.toLowerCase()} from the gate.
    </p>
  )
}

/** The "Passkey recovery" row: what is pending, and a link to the recovery page. */
function RecoveryRow({ load, now }: { load: RecoveryLoad; now?: number }) {
  const [loadedAt] = React.useState(() => now ?? Date.now())
  const window =
    load.status === "ready" &&
    load.value !== null &&
    recoveryPhase(load.value, loadedAt) !== "expired"
      ? load.value
      : null
  const status =
    load.status === "unavailable"
      ? null
      : window === null
        ? "No recovery pending"
        : recoveryPhase(window, loadedAt) === "matured"
          ? "Pending · matured"
          : `Pending · matures in ${formatMaturesIn(window, loadedAt)}`
  return (
    <Link
      href="/settings/recovery"
      className="flex min-h-11 items-center justify-between gap-3 py-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <div className="flex min-w-0 flex-col">
        <span className="text-sm">Passkey recovery</span>
        {status === null ? null : (
          <span role="status" className="text-xs text-muted-foreground">
            {status}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {window === null ? null : (
          <Badge variant="outline">
            <Clock aria-hidden />
            Pending
          </Badge>
        )}
        <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
      </div>
    </Link>
  )
}

function PasskeysSection({
  load,
  recovery,
  now,
}: {
  load: SettingsData["passkeys"]
  recovery: RecoveryLoad
  now?: number
}) {
  return (
    <Section
      id="devices"
      title="Devices and passkeys"
      tip="Passkeys are enrolled and removed from the Mac. This list is read-only here."
    >
      {load.status === "ready" ? (
        load.value.length === 0 ? (
          <p role="status" className="text-sm text-muted-foreground">
            No passkey is enrolled.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {load.value.map((passkey) => (
              <li
                key={passkey.fingerprint}
                className="flex min-h-11 items-center justify-between gap-3 py-2"
              >
                <div className="flex min-w-0 flex-col">
                  <span className="font-mono text-sm">
                    {shortFingerprint(passkey.fingerprint)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    Created{" "}
                    <time dateTime={passkey.createdAt}>
                      {formatDateTime(passkey.createdAt)}
                    </time>
                    {passkey.revokedAt ? (
                      <>
                        {", revoked "}
                        <time dateTime={passkey.revokedAt}>
                          {formatDateTime(passkey.revokedAt)}
                        </time>
                      </>
                    ) : null}
                  </span>
                </div>
                <Badge
                  variant={
                    isRevoked(passkey)
                      ? "destructive"
                      : passkey.current
                        ? "secondary"
                        : "outline"
                  }
                >
                  {isRevoked(passkey)
                    ? "Revoked"
                    : passkey.current
                      ? "This device"
                      : "Active"}
                </Badge>
              </li>
            ))}
          </ul>
        )
      ) : (
        <SectionError load={load} what="Passkeys" />
      )}
      <RecoveryRow load={recovery} now={now} />
    </Section>
  )
}

function PermissionsSection({ load }: { load: SettingsData["permissions"] }) {
  return (
    <Section
      id="assistant"
      title="Assistant behaviour"
      tip="Each kind of action has a tier: automatic, needs your approval, or forbidden. Only the Mac changes them; this table is read-only."
    >
      {load.status === "ready" ? (
        <>
          <ul className="flex flex-col divide-y divide-border">
            {load.value.tiers.map((row) => {
              const why = reasonLabel(row.reason)
              return (
                <li
                  key={row.kind}
                  className="flex min-h-11 items-center justify-between gap-3 py-2"
                >
                  <span className="min-w-0 font-mono text-sm break-all">
                    {row.kind}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <Badge
                      variant={
                        row.tier === "forbidden"
                          ? "destructive"
                          : row.tier === "approval"
                            ? "default"
                            : "outline"
                      }
                    >
                      {TIER_LABELS[row.tier]}
                    </Badge>
                    {why ? (
                      <InfoTip label={`Why ${row.kind} is forbidden`}>
                        {why}
                      </InfoTip>
                    ) : null}
                  </span>
                </li>
              )
            })}
          </ul>
          {load.value.forbiddenKinds.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">Forbidden</span>
              <ul aria-label="Forbidden kinds" className="flex flex-wrap gap-1">
                {load.value.forbiddenKinds.map((kind) => (
                  <li key={kind}>
                    <Badge variant="destructive">{kind}</Badge>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      ) : (
        <SectionError load={load} what="Permissions" />
      )}
      <ClaudeAccessRow />
    </Section>
  )
}

/** The way to the signed table of what Claude sees through eido (ADR 0019). */
function ClaudeAccessRow() {
  return (
    <div className="flex min-h-11 items-center justify-between gap-3">
      <span className="flex min-w-0 flex-col">
        <span className="text-sm">Claude access</span>
        <span className="text-xs text-muted-foreground">
          What Claude can see and propose through eido
        </span>
      </span>
      <Link
        href="/settings/assistant"
        className={`${buttonVariants({ variant: "outline" })} min-h-11 shrink-0`}
      >
        Edit
      </Link>
    </div>
  )
}

function AllowedFoldersRow({ load }: { load: SettingsData["fileRoots"] }) {
  if (load.status !== "ready")
    return <SectionError load={load} what="Allowed folder list" />
  const count = load.value.roots.length
  return (
    <div className="flex min-h-11 items-center justify-between gap-3">
      <span className="flex min-w-0 flex-col">
        <span className="text-sm">Allowed folders</span>
        <span className="text-xs text-muted-foreground">
          {folderCount(count)}
        </span>
      </span>
      <span className="flex shrink-0 gap-2">
        <Link
          href="/settings/folders/edit"
          className={`${buttonVariants({ variant: "outline" })} min-h-11`}
        >
          Edit
        </Link>
        {count > 0 ? (
          <Link
            href="/settings/folders/review"
            className={`${buttonVariants({ variant: "outline" })} min-h-11`}
          >
            Review
          </Link>
        ) : null}
      </span>
    </div>
  )
}

function DataSection({
  load,
  fileRoots,
}: {
  load: SettingsData["backup"]
  fileRoots: SettingsData["fileRoots"]
}) {
  return (
    <Section
      id="data"
      title="Data"
      tip="Encrypted backups run on the Mac. The gate checks snapshot freshness; a backup older than 36 hours is marked stale."
    >
      {load.status === "ready" ? (
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm">Last backup</span>
          {load.value.status === "never_run" ? (
            <Badge
              role="status"
              variant="outline"
              className="border-amber-500/40 text-amber-600 dark:border-amber-400/40 dark:text-amber-400"
            >
              No backup yet
            </Badge>
          ) : load.value.status === "stale" ? (
            <Badge
              role="status"
              variant="outline"
              className="gap-1.5 border-amber-500/40 text-amber-600 dark:border-amber-400/40 dark:text-amber-400"
            >
              <span
                className="size-1.5 rounded-full bg-amber-500"
                aria-hidden
              />
              <time dateTime={load.value.lastSuccess}>
                {formatDateTime(load.value.lastSuccess)}
              </time>
              <span>· Stale</span>
            </Badge>
          ) : (
            <Badge variant="outline">
              <time dateTime={load.value.lastSuccess}>
                {formatDateTime(load.value.lastSuccess)}
              </time>
            </Badge>
          )}
        </div>
      ) : (
        <SectionError load={load} what="Backup status" />
      )}
      <AllowedFoldersRow load={fileRoots} />
    </Section>
  )
}

const WARN_BADGE =
  "border-amber-500/40 text-amber-600 dark:border-amber-400/40 dark:text-amber-400"

function SimpleFinAccountRow({
  account,
  entities,
  saving,
  onChoose,
}: {
  account: SimpleFinAccount
  entities: EntityOption[]
  saving: string | null
  onChoose: (entityId: string) => void
}) {
  const labelId = React.useId()
  const shown = saving ?? account.entityId
  const shownName = entities.find((e) => e.id === shown)?.name
  return (
    <li className="flex flex-col gap-2 py-3 md:grid md:grid-cols-[minmax(0,1fr)_auto_14rem] md:items-center md:gap-4 md:py-2">
      <div className="flex min-w-0 items-baseline justify-between gap-3 md:flex-col md:items-start md:gap-0.5">
        <span className="min-w-0 truncate text-sm">{account.name}</span>
        {account.backfillPending ? (
          <span className="hidden text-xs text-muted-foreground md:inline">
            Older transactions pending
          </span>
        ) : null}
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums md:hidden">
          {balanceLine(account)}
        </span>
      </div>
      <span className="hidden text-sm text-muted-foreground tabular-nums md:inline">
        {balanceLine(account)}
      </span>
      {entities.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span
            id={labelId}
            className="text-xs font-medium text-muted-foreground md:sr-only"
          >
            Entity<span className="sr-only"> for {account.name}</span>
          </span>
          <Select
            value={shown}
            disabled={saving !== null}
            onValueChange={(value) => {
              if (typeof value === "string" && value !== account.entityId)
                onChoose(value)
            }}
          >
            <SelectTrigger
              aria-labelledby={labelId}
              className={`min-h-11 w-full ${shown === null ? WARN_BADGE : ""}`}
            >
              <SelectValue>{shownName ?? "Choose entity"}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {entities.map((entity) => (
                <SelectItem key={entity.id} value={entity.id}>
                  {entity.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
      {account.backfillPending ? (
        <span className="text-xs text-muted-foreground md:hidden">
          Older transactions pending
        </span>
      ) : null}
    </li>
  )
}

/**
 * The sync row at the top of the SimpleFIN section: the next scheduled sync, today's request
 * count and a Sync now button. One click sends one request; the button is disabled while it is in
 * flight, while the daily budget is spent and while the host cannot be reached. After every
 * response the counts are read again, and after a synced one `onSynced` re-reads the accounts.
 */
function SimpleFinSyncRow({ onSynced }: { onSynced?: () => void }) {
  const [health, setHealth] = React.useState<SimpleFinHealthLoad | null>(null)
  const [syncing, setSyncing] = React.useState(false)
  const [outcome, setOutcome] = React.useState<SimpleFinSyncOutcome | null>(
    null
  )
  const mounted = React.useRef(true)
  const inFlight = React.useRef(false)

  React.useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    void loadSimpleFinHealth(controller.signal).then((next) => {
      if (!controller.signal.aborted) setHealth(next)
    })
    return () => {
      mounted.current = false
      controller.abort()
    }
  }, [])

  const sync = () => {
    if (inFlight.current) return
    inFlight.current = true
    setSyncing(true)
    setOutcome(null)
    void (async () => {
      const result = await runSimpleFinSync()
      const next = await loadSimpleFinHealth(new AbortController().signal)
      inFlight.current = false
      if (!mounted.current) return
      setOutcome(result)
      setHealth(next)
      setSyncing(false)
      if (result.status === "synced") onSynced?.()
    })()
  }

  if (health === null) return <Skeleton className="h-8 w-full" />

  const offline = health.status === "offline"
  const spent =
    (health.status === "ready" && budgetSpent(health.health)) ||
    (outcome?.status === "refused" && outcome.reason === "daily_limit")
  const line =
    health.status === "ready" ? syncLine(health.health) : SYNC_OFFLINE_LINE
  const lastError =
    health.status === "ready" ? health.health.lastError : undefined

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {offline ? (
          <p role="status" className="text-xs text-muted-foreground">
            {SYNC_OFFLINE_LINE}
          </p>
        ) : line !== "" ? (
          <p className="text-xs text-muted-foreground tabular-nums">{line}</p>
        ) : (
          <span />
        )}
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={syncing || offline || spent}
          onClick={sync}
        >
          {syncing ? (
            <Loader2 aria-hidden className="size-4 animate-spin" />
          ) : (
            <RefreshCw aria-hidden className="size-4" />
          )}
          {syncing ? "Syncing…" : "Sync now"}
        </Button>
      </div>
      {syncing ? (
        <p role="status" className="sr-only">
          {SYNCING_MESSAGE}
        </p>
      ) : null}
      {outcome?.status === "synced" ? (
        <p role="status" className="text-sm">
          {syncedMessage(outcome.nextSyncAt)}
        </p>
      ) : null}
      {outcome?.status === "refused" && outcome.reason === "daily_limit" ? (
        <Alert>
          <AlertDescription>
            {dailyLimitMessage(outcome.nextSyncAt)}
          </AlertDescription>
        </Alert>
      ) : null}
      {outcome?.status === "refused" &&
      outcome.reason === "connector_unavailable" ? (
        <Alert variant="destructive">
          <AlertDescription>{UNAVAILABLE_MESSAGE}</AlertDescription>
        </Alert>
      ) : null}
      {outcome?.status === "refused" && outcome.reason === "sync_failed" ? (
        <Alert variant="destructive">
          <AlertDescription>
            {SYNC_FAILED_MESSAGE}
            {lastError === undefined ? null : (
              <span className="block text-xs">{lastError}</span>
            )}
          </AlertDescription>
        </Alert>
      ) : null}
      {outcome?.status === "failed" ? (
        <Alert variant="destructive">
          <AlertDescription>{REQUEST_FAILED_MESSAGE}</AlertDescription>
        </Alert>
      ) : null}
    </div>
  )
}

/** Shown only when core has SimpleFIN configured; choosing an entity saves at once. */
function SimpleFinAccountsSection() {
  const [load, setLoad] = React.useState<SimpleFinAccountsLoad | null>(null)
  const [saving, setSaving] = React.useState<{
    accountId: string
    entityId: string
  } | null>(null)
  const [failedName, setFailedName] = React.useState<string | null>(null)

  React.useEffect(() => {
    const controller = new AbortController()
    void loadSimpleFinAccounts(controller.signal).then((next) => {
      if (!controller.signal.aborted) setLoad(next)
    })
    return () => controller.abort()
  }, [])

  const refreshAccounts = React.useCallback(() => {
    void loadSimpleFinAccounts(new AbortController().signal).then((next) => {
      if (next.status === "ready") setLoad(next)
    })
  }, [])

  if (load?.status === "not_configured") return null

  const choose = (account: SimpleFinAccount, entityId: string) => {
    if (saving !== null) return
    setSaving({ accountId: account.id, entityId })
    setFailedName(null)
    void saveSimpleFinEntity(account.id, entityId).then((saved) => {
      setSaving(null)
      if (saved === null) {
        setFailedName(account.name)
        return
      }
      setLoad((current) =>
        current?.status === "ready"
          ? {
              ...current,
              accounts: current.accounts.map((a) =>
                a.id === saved.id ? saved : a
              ),
            }
          : current
      )
    })
  }

  const body = () => {
    if (load === null)
      return (
        <>
          <p role="status" className="sr-only">
            Loading SimpleFIN accounts…
          </p>
          <SimpleFinRowsSkeleton />
        </>
      )
    if (load.status === "offline")
      return (
        <p role="status" className="flex items-center gap-2 text-sm">
          <WifiOff aria-hidden className="size-4 shrink-0" />
          Offline. SimpleFIN accounts are not stored on this device.
        </p>
      )
    if (load.status !== "ready")
      return (
        <p role="alert" className="text-sm">
          Could not read SimpleFIN accounts from core.
        </p>
      )
    if (load.accounts.length === 0)
      return (
        <p role="status" className="text-sm text-muted-foreground">
          No SimpleFIN accounts yet.
        </p>
      )
    const summary = unassignedSummary(load.accounts)
    return (
      <>
        {load.entities.length === 0 ? (
          <p role="status" className="text-sm">
            Add an entity on{" "}
            <Link href="/profile" className="underline underline-offset-4">
              Profile
            </Link>{" "}
            first.
          </p>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {summary.unassigned === 0 ? (
              summary.label
            ) : (
              <Badge variant="outline" className={WARN_BADGE}>
                {summary.label}
              </Badge>
            )}
          </p>
        )}
        {failedName === null ? null : (
          <Alert variant="destructive">
            <AlertDescription>{saveErrorMessage(failedName)}</AlertDescription>
          </Alert>
        )}
        <div
          aria-hidden
          className="hidden grid-cols-[minmax(0,1fr)_auto_14rem] gap-4 text-xs text-muted-foreground md:grid"
        >
          <span>Account</span>
          <span>Balance</span>
          <span>Entity</span>
        </div>
        <ul className="flex flex-col divide-y divide-border">
          {load.accounts.map((account) => (
            <SimpleFinAccountRow
              key={account.id}
              account={account}
              entities={load.entities}
              saving={saving?.accountId === account.id ? saving.entityId : null}
              onChoose={(entityId) => choose(account, entityId)}
            />
          ))}
        </ul>
      </>
    )
  }

  return (
    <Section
      id="simplefin"
      anchor="simplefin"
      title="SimpleFIN accounts"
      tip="Transactions of an account with no entity are not stored."
    >
      {load?.status === "ready" ? (
        <SimpleFinSyncRow onSynced={refreshAccounts} />
      ) : null}
      {body()}
    </Section>
  )
}

function SecuritySection({ load }: { load: SettingsData["chain"] }) {
  return (
    <Section
      id="security"
      title="Security"
      tip="The audit log links every row to the one before it. The gate checks the chain; a broken link means the log was changed."
    >
      {load.status === "ready" ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm">Audit chain</span>
            <Badge variant={load.value.ok ? "outline" : "destructive"}>
              {chainSummary(load.value)}
            </Badge>
          </div>
          {chainReason(load.value) ? (
            <p role="alert" className="text-sm">
              {chainReason(load.value)}
            </p>
          ) : null}
        </div>
      ) : (
        <SectionError load={load} what="Audit chain status" />
      )}
    </Section>
  )
}

function AboutSection({ info }: { info: AboutInfo }) {
  return (
    <Section id="about" title="About">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
        <div className="flex flex-col gap-0.5">
          <dt className="text-xs text-muted-foreground">Version</dt>
          <dd className="text-sm">{info.version}</dd>
        </div>
        {info.buildId ? (
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-muted-foreground">Build</dt>
            <dd className="font-mono text-sm break-all">{info.buildId}</dd>
          </div>
        ) : null}
      </dl>
    </Section>
  )
}

/** Phones reach Profile and Admin from here; the desktop sidebar links them directly. */
function PhoneRow({
  href,
  label,
  icon: Icon,
}: {
  href: string
  label: string
  icon: typeof UserRound
}) {
  return (
    <Link
      href={href}
      className="flex min-h-11 items-center gap-3 rounded-xl border bg-card px-4 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50 md:hidden"
    >
      <Icon aria-hidden className="size-4 text-muted-foreground" />
      <span className="flex-1">{label}</span>
      <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
    </Link>
  )
}

function PhoneRows() {
  return (
    <>
      <PhoneRow href="/profile" label="Profile" icon={UserRound} />
      <PhoneRow href="/admin" label="Admin" icon={Shield} />
    </>
  )
}

function SettingsBody({
  state,
  onRetry,
  about = aboutInfo(),
  pushDevice,
  now,
}: {
  state: SettingsState
  onRetry: () => void
  about?: AboutInfo | null
  pushDevice?: PushDevice
  /** The time the recovery countdown is measured from; the current time when omitted. */
  now?: number
}) {
  if (state.status === "loading")
    return (
      <>
        <p role="status" className="sr-only">
          Loading settings…
        </p>
        <PhoneRows />
        <AppearanceSection key="appearance" />
        <NotificationsSection key="notifications" device={pushDevice} />
        <SettingsSectionSkeleton section="passkeys" />
        <SettingsSectionSkeleton section="permissions" />
        <SettingsSectionSkeleton section="data" />
        <SimpleFinAccountsSection key="simplefin" />
        <SettingsSectionSkeleton section="security" />
        {about ? <AboutSection info={about} /> : null}
      </>
    )
  const failed = [
    state.passkeys,
    state.permissions,
    state.backup,
    state.chain,
    state.fileRoots,
  ].some((s) => s.status === "offline" || s.status === "error")
  return (
    <>
      <PhoneRows />
      <AppearanceSection key="appearance" />
      <NotificationsSection key="notifications" device={pushDevice} />
      <PasskeysSection
        load={state.passkeys}
        recovery={state.recovery}
        now={now}
      />
      <PermissionsSection load={state.permissions} />
      <DataSection load={state.backup} fileRoots={state.fileRoots} />
      <SimpleFinAccountsSection key="simplefin" />
      <SecuritySection load={state.chain} />
      {about ? <AboutSection info={about} /> : null}
      {failed ? (
        <Button
          variant="outline"
          onClick={onRetry}
          className="min-h-11 self-start"
        >
          Retry
        </Button>
      ) : null}
    </>
  )
}

function SettingsView() {
  const { state, retry } = useSettings()
  return (
    <TooltipProvider>
      <header className="flex flex-col gap-0.5">
        <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
      </header>
      <div className="flex max-w-2xl flex-col gap-4">
        <SettingsBody state={state} onRetry={retry} />
      </div>
    </TooltipProvider>
  )
}

export {
  NotificationsSection,
  SettingsBody,
  SettingsView,
  SimpleFinAccountsSection,
  SimpleFinSyncRow,
}
export type { SettingsState }
