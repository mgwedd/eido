"use client"

import { Loader2, RefreshCw, WifiOff } from "lucide-react"
import * as React from "react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@eido/ui/components/select"
import { Skeleton } from "@eido/ui/components/skeleton"
import { useOpenThing } from "@/components/things/context"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { whyNow } from "@/lib/connector-trouble"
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

function AccountRow({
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
  const shown = saving ?? account.entityId
  const shownName = entities.find((e) => e.id === shown)?.name
  return (
    <ThingRow
      title={account.name}
      detail={
        account.backfillPending
          ? `${balanceLine(account)} · Older transactions pending`
          : balanceLine(account)
      }
    >
      {entities.length > 0 ? (
        <Select
          value={shown}
          disabled={saving !== null}
          onValueChange={(value) => {
            if (typeof value === "string" && value !== account.entityId)
              onChoose(value)
          }}
        >
          <SelectTrigger
            aria-label={`${account.name} counts as`}
            className={`min-h-11 w-32 shrink-0 @md:w-44 ${shown === null ? "border-dashed border-wait text-wait" : ""}`}
          >
            <SelectValue>{shownName ?? "Choose"}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {entities.map((entity) => (
              <SelectItem key={entity.id} value={entity.id}>
                {entity.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
    </ThingRow>
  )
}

/**
 * The bank's sync row: the next scheduled sync, today's request
 * count and a Sync now button. One click sends one request; the button is disabled while it is in
 * flight, while the daily budget is spent and while the host cannot be reached. After every
 * response the counts are read again, and after a synced one `onSynced` re-reads the accounts.
 */
export function BankSyncRow({ onSynced }: { onSynced?: () => void }) {
  const [health, setHealth] = React.useState<SimpleFinHealthLoad | null>(null)
  const [syncing, setSyncing] = React.useState(false)
  const [outcome, setOutcome] = React.useState<SimpleFinSyncOutcome | null>(
    null
  )
  /** What the Mac says is wrong, after a sync that failed. */
  const [why, setWhy] = React.useState<string | undefined>()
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
      const [next, wrong] = await Promise.all([
        loadSimpleFinHealth(new AbortController().signal),
        result.status === "refused" && result.reason === "sync_failed"
          ? whyNow("simplefin")
          : undefined,
      ])
      inFlight.current = false
      if (!mounted.current) return
      setOutcome(result)
      setHealth(next)
      setWhy(wrong)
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
            {why === undefined ? null : (
              <span className="block text-xs">{why}</span>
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

/**
 * The bank's sync and its accounts, each with what it counts as; a choice saves at once. Nothing
 * when core has no SimpleFIN. A short card lists the accounts that need a choice first.
 */
export function BankAccounts({
  limit,
  onMore,
}: {
  /** The most accounts to list; every one without it. */
  limit?: number
  /** Shows the rest; called from "N more". */
  onMore: () => void
}) {
  const open = useOpenThing()
  const [load, setLoad] = React.useState<SimpleFinAccountsLoad | null>(null)
  const [saving, setSaving] = React.useState<{
    accountId: string
    entityId: string
  } | null>(null)
  const [failedName, setFailedName] = React.useState<string | null>(null)
  // The accounts that needed a choice when they were read stay first while the owner chooses.
  const [first, setFirst] = React.useState<ReadonlySet<string>>(new Set())

  React.useEffect(() => {
    const controller = new AbortController()
    void loadSimpleFinAccounts(controller.signal).then((next) => {
      if (controller.signal.aborted) return
      setLoad(next)
      if (next.status === "ready")
        setFirst(
          new Set(
            next.accounts.filter((a) => a.entityId === null).map((a) => a.id)
          )
        )
    })
    return () => controller.abort()
  }, [])

  const refreshAccounts = React.useCallback(() => {
    void loadSimpleFinAccounts(new AbortController().signal).then((next) => {
      if (next.status === "ready") setLoad(next)
    })
  }, [])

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

  if (load === null)
    return (
      <>
        <p role="status" className="sr-only">
          Loading bank accounts…
        </p>
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </>
    )
  if (load.status === "not_configured") return null
  if (load.status === "offline")
    return (
      <p role="status" className="flex items-center gap-2 text-sm">
        <WifiOff aria-hidden className="size-4 shrink-0" />
        Offline. Bank accounts are not stored on this device.
      </p>
    )
  if (load.status === "error")
    return (
      <p role="alert" className="text-sm">
        Could not read the bank accounts.
      </p>
    )

  const { accounts, entities } = load
  const { label } = unassignedSummary(accounts)
  const shown =
    limit === undefined
      ? accounts
      : [...accounts]
          .sort((a, b) => Number(first.has(b.id)) - Number(first.has(a.id)))
          .slice(0, limit)
  const hidden = accounts.length - shown.length
  return (
    <>
      <BankSyncRow onSynced={refreshAccounts} />
      {accounts.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          No accounts yet.
        </p>
      ) : entities.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="text-sm">
            Add a business first, then choose what each account counts as.
          </p>
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => open("you")}
          >
            Add a business
          </Button>
        </div>
      ) : label === "" ? null : (
        <p role="status" className="text-sm">
          {label}
        </p>
      )}
      {failedName === null ? null : (
        <Alert variant="destructive">
          <AlertDescription>{saveErrorMessage(failedName)}</AlertDescription>
        </Alert>
      )}
      <ThingRows aria-label="Bank accounts">
        {shown.map((account) => (
          <li key={account.id}>
            <AccountRow
              account={account}
              entities={entities}
              saving={saving?.accountId === account.id ? saving.entityId : null}
              onChoose={(entityId) => choose(account, entityId)}
            />
          </li>
        ))}
      </ThingRows>
      {hidden > 0 ? (
        <Button
          variant="link"
          className="min-h-11 self-start px-0"
          onClick={onMore}
        >
          {hidden} more
        </Button>
      ) : null}
    </>
  )
}
