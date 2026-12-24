// @vitest-environment happy-dom
import { TransactionsBody } from "../components/transactions-view"
import type { TransactionItem } from "../lib/transactions"
import { groceries, NOW, rent } from "./fixtures/transactions"
import { describeStates } from "./render-states"

type State = Parameters<typeof TransactionsBody>[0]["state"]
const ready = (
  rows: readonly TransactionItem[],
  over: Partial<Extract<State, { status: "ready" }>> = {}
): State => ({
  status: "ready",
  page: { rows, nextOffset: null, extra: {} },
  more: "idle",
  ...over,
})
const body =
  (state: State, filters: Record<string, string> = {}) =>
  () => (
    <TransactionsBody
      state={state}
      size="full"
      filters={filters}
      now={NOW}
      onRetry={() => undefined}
      onLoadMore={() => undefined}
      onClearFilters={() => undefined}
    />
  )

describeStates("Transactions", [
  {
    state: "loading",
    render: body({ status: "loading" }),
    role: "status",
    message: "Loading transactions…",
  },
  {
    state: "empty",
    render: body(ready([])),
    role: "status",
    message:
      "No transactions yet. They come in once a bank is connected. Connections",
  },
  {
    state: "no results",
    render: body(ready([]), { entity: "e1" }),
    role: "status",
    message: "No transactions with these filters.",
  },
  {
    state: "populated",
    render: body(ready([groceries, rent])),
    role: "status",
    message: "Oct 1 – Oct 17 · 2 transactions",
  },
  {
    state: "offline",
    render: body({ status: "offline" }),
    role: "status",
    message: "Offline. No transactions are kept on this device.",
  },
  {
    state: "error",
    render: body({ status: "error" }),
    role: "alert",
    message: "Couldn't load your transactions.",
  },
  {
    state: "load more failed",
    render: body(ready([groceries], { more: "error" })),
    role: "alert",
    message: "Could not load more.",
  },
])
