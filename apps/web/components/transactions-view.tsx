"use client"

import * as React from "react"
import Link from "next/link"
import { Banknote } from "lucide-react"
import { Button } from "@eido/ui/components/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@eido/ui/components/select"
import {
  BusinessFilter,
  CardFoot,
  ListNote,
  LoadFailed,
  LoadingRows,
  LoadMore,
  OpenButton,
} from "@/components/list-parts"
import type { ThingSize } from "@/components/things/context"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { useBusinesses } from "@/hooks/use-businesses"
import { usePages, type PageLoad, type PagesState } from "@/hooks/use-pages"
import { thingHref } from "@/lib/things"
import { moreDueText, type FilterEntity } from "@/lib/today-due-soon"
import {
  formatAmount,
  formatPostedDate,
  formatStoredTimestamp,
  loadCachedTransactions,
  loadTransactions,
  summarizeTransactions,
  TRANSACTIONS_PAGE_SIZE,
  type TransactionAccount,
  type TransactionItem,
} from "@/lib/transactions"

const CARD_ROWS = 5

interface Extra {
  /** Set when the rows are the ones kept on this device, since the Mac could not be asked. */
  storedAt?: string
}

export type TransactionsState = PagesState<TransactionItem, Extra>

function AccountFilter({
  accounts,
  value,
  onChange,
}: {
  accounts: readonly TransactionAccount[]
  value: string
  onChange: (accountId: string) => void
}) {
  if (accounts.length < 2 && value === "all") return null
  const items: Record<string, string> = { all: "All accounts" }
  for (const { id, name } of accounts) items[id] = name
  return (
    <Select
      value={value}
      items={items}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next)
      }}
    >
      <SelectTrigger
        aria-label="Account"
        className="min-h-11 max-w-full rounded-full px-4"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">All accounts</SelectItem>
        {accounts.map((account) => (
          <SelectItem key={account.id} value={account.id}>
            {account.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function TransactionRow({
  row,
  now,
  full,
}: {
  row: TransactionItem
  now: Date
  full: boolean
}) {
  const date = formatPostedDate(row.postedAt, now)
  return (
    <li>
      <ThingRow
        mark={
          <Banknote
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        }
        title={row.description}
        detail={
          full ? (
            <>
              {`${date} · ${row.account.name} · ${row.entity.name}`}
              {row.linkedObligation === null ? null : (
                <>
                  {" · "}
                  <Link
                    href={thingHref("bills", {
                      obligation: String(row.linkedObligation.id),
                    })}
                    className="inline-block py-1 underline underline-offset-4"
                  >
                    {row.linkedObligation.action}
                  </Link>
                </>
              )}
            </>
          ) : (
            date
          )
        }
      >
        <span className="font-medium whitespace-nowrap tabular-nums">
          {formatAmount(row.amountCents, row.currency)}
        </span>
      </ThingRow>
    </li>
  )
}

/** The list for each state; no filter or fetch logic lives here. */
export function TransactionsBody({
  state,
  size,
  filters,
  now = new Date(),
  onRetry,
  onLoadMore,
  onClearFilters,
}: {
  state: TransactionsState
  size: ThingSize
  /** The filters in use: with one, an empty list is "no match", not "no data". */
  filters: Readonly<Record<string, string>>
  now?: Date
  onRetry: () => void
  onLoadMore: () => void
  onClearFilters: () => void
}) {
  const full = size === "full"
  if (state.status === "loading")
    return <LoadingRows label="Loading transactions…" rows={full ? 6 : 3} />
  if (state.status === "error")
    return (
      <LoadFailed
        message="Couldn't load your transactions."
        onRetry={onRetry}
      />
    )
  if (state.status === "offline")
    return (
      <ListNote>Offline. No transactions are kept on this device.</ListNote>
    )

  const { rows, nextOffset, extra } = state.page
  if (rows.length === 0)
    return Object.keys(filters).length === 0 ? (
      <ListNote>
        No transactions yet. They come in once a bank is connected.{" "}
        <Link
          href={thingHref("connections")}
          className="underline underline-offset-4"
        >
          Connections
        </Link>
      </ListNote>
    ) : (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ListNote>No transactions with these filters.</ListNote>
        <Button variant="outline" className="min-h-11" onClick={onClearFilters}>
          Clear filters
        </Button>
      </div>
    )

  const shown = full ? rows : rows.slice(0, CARD_ROWS)
  const hidden = rows.length - shown.length
  return (
    <>
      {extra.storedAt === undefined ? null : (
        <ListNote>
          Offline. Kept {formatStoredTimestamp(extra.storedAt)}.
        </ListNote>
      )}
      <ThingRows aria-label="Transactions">
        {shown.map((row) => (
          <TransactionRow key={row.id} row={row} now={now} full={full} />
        ))}
      </ThingRows>
      {full ? (
        <>
          <p role="status" className="text-sm text-muted-foreground">
            {summarizeTransactions(rows, now)}
          </p>
          <LoadMore
            more={state.more}
            hasNext={extra.storedAt === undefined && nextOffset !== null}
            onLoadMore={onLoadMore}
          />
        </>
      ) : (
        <CardFoot>
          <OpenButton kind="money" params={filters}>
            {hidden === 0
              ? "All transactions"
              : moreDueText(hidden, nextOffset !== null)}
          </OpenButton>
        </CardFoot>
      )}
    </>
  )
}

/** The rows kept on this device, for the filters in use, when the Mac cannot be asked. */
function keptPage(
  entity: string,
  account: string
): PageLoad<TransactionItem, Extra> {
  const kept = loadCachedTransactions()
  if (kept === null || kept.data.transactions.length === 0)
    return { status: "offline" }
  return {
    status: "ok",
    page: {
      rows: kept.data.transactions.filter(
        (row) =>
          (entity === "all" || row.entity.id === entity) &&
          (account === "all" || row.account.id === account)
      ),
      nextOffset: null,
      extra: { storedAt: kept.storedAt },
    },
  }
}

/** The businesses of the rows kept on this device, for the filter while core cannot name them. */
function keptBusinesses(): readonly FilterEntity[] {
  const rows = loadCachedTransactions()?.data.transactions ?? []
  return [
    ...new Map(
      rows.map(({ entity }): [string, FilterEntity] => [entity.id, entity])
    ).values(),
  ]
}

export interface TransactionsViewProps {
  initialEntity?: string
  initialAccount?: string
  size?: ThingSize
  now?: Date
}

/** The bank's transactions, newest first. Read only. */
export function TransactionsView({
  initialEntity = "all",
  initialAccount = "all",
  size = "full",
  now = new Date(),
}: TransactionsViewProps) {
  const [entity, setEntity] = React.useState(initialEntity)
  const [account, setAccount] = React.useState(initialAccount)
  // Kept through a change of filter, so the choice keeps its name while the rows load.
  const [accounts, setAccounts] = React.useState<readonly TransactionAccount[]>(
    []
  )
  const businesses = useBusinesses()
  const { state, retry, loadMore } = usePages<TransactionItem, Extra>(
    `${entity} ${account}`,
    async (offset, signal) => {
      const result = await loadTransactions(signal, {
        entity,
        account,
        limit: TRANSACTIONS_PAGE_SIZE,
        offset,
      })
      if (result.status === "offline" && offset === 0) {
        setAccounts(loadCachedTransactions()?.data.accounts ?? [])
        return keptPage(entity, account)
      }
      if (result.status !== "ok") return result
      const { transactions, nextOffset } = result.data
      setAccounts(result.data.accounts)
      return {
        status: "ok",
        page: { rows: transactions, nextOffset, extra: {} },
      }
    }
  )
  const stored =
    state.status === "ready" && state.page.extra.storedAt !== undefined
  return (
    <div className="@container flex flex-col gap-3">
      {size === "full" ? (
        <div className="flex flex-wrap gap-3">
          <BusinessFilter
            businesses={
              stored && businesses.length === 0 ? keptBusinesses() : businesses
            }
            value={entity}
            onChange={setEntity}
          />
          <AccountFilter
            accounts={accounts}
            value={account}
            onChange={setAccount}
          />
        </div>
      ) : null}
      <TransactionsBody
        state={state}
        size={size}
        filters={{
          ...(entity === "all" ? {} : { entity }),
          ...(account === "all" ? {} : { account }),
        }}
        now={now}
        onRetry={retry}
        onLoadMore={loadMore}
        onClearFilters={() => {
          setEntity("all")
          setAccount("all")
        }}
      />
    </div>
  )
}
