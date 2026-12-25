"use client"

import * as React from "react"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { expiredUnlockUrl } from "@/lib/auth/unlock"

export interface Page<Row, Extra> {
  rows: readonly Row[]
  nextOffset: number | null
  /** What came with the rows and is not one. */
  extra: Extra
}

export type PageLoad<Row, Extra> =
  | { status: "ok"; page: Page<Row, Extra> }
  | { status: "unauthenticated" }
  | { status: "offline" }
  | { status: "error" }

export type PagesState<Row, Extra> =
  | { status: "loading" }
  | { status: "offline" }
  | { status: "error" }
  | {
      status: "ready"
      page: Page<Row, Extra>
      /** Loading the next page: the rows already shown stay whatever comes of it. */
      more: "idle" | "loading" | "error"
    }

export interface Pages<Row, Extra> {
  state: PagesState<Row, Extra>
  /** Reads it again behind the rows shown, as many of them as there are. */
  reload: () => void
  /** Reads it again after a failure, saying so. */
  retry: () => void
  loadMore: () => void
}

/**
 * A list read page by page. `key` names what is asked for: another key starts over. The list is
 * read again when the owner comes back, unless they had loaded more of it, and a later read that
 * fails leaves the rows on screen. An ended session goes to the unlock page.
 */
export function usePages<Row, Extra>(
  key: string,
  load: (offset: number, signal: AbortSignal) => Promise<PageLoad<Row, Extra>>
): Pages<Row, Extra> {
  const latest = React.useRef(load)
  React.useEffect(() => {
    latest.current = load
  })
  const [held, setHeld] = React.useState<{
    key: string
    value: PagesState<Row, Extra>
  }>({ key, value: { status: "loading" } })
  const [attempt, setAttempt] = React.useState(0)
  const [extended, setExtended] = React.useState(false)
  /** How many rows are on screen, which a later read brings back. */
  const shown = React.useRef(0)
  const state: PagesState<Row, Extra> =
    held.key === key ? held.value : { status: "loading" }
  React.useEffect(() => {
    shown.current = state.status === "ready" ? state.page.rows.length : 0
  })

  const settle = React.useCallback(
    (
      result: PageLoad<Row, Extra>,
      next: (
        result: Exclude<PageLoad<Row, Extra>, { status: "unauthenticated" }>,
        current: PagesState<Row, Extra> | null
      ) => PagesState<Row, Extra> | null
    ) => {
      if (result.status === "unauthenticated") {
        window.location.replace(
          expiredUnlockUrl(window.location.pathname + window.location.search)
        )
        return
      }
      setHeld((current) => {
        const value = next(result, current.key === key ? current.value : null)
        return value === null ? current : { key, value }
      })
    },
    [key]
  )

  React.useEffect(() => {
    const controller = new AbortController()
    const want = shown.current
    const read = (offset: number) =>
      latest
        .current(offset, controller.signal)
        .catch((): PageLoad<Row, Extra> => ({ status: "error" }))
    void (async () => {
      let result = await read(0)
      let pages = 1
      while (
        !controller.signal.aborted &&
        result.status === "ok" &&
        result.page.nextOffset !== null &&
        result.page.rows.length < want
      ) {
        const { rows, extra, nextOffset } = result.page
        const next = await read(nextOffset)
        pages += 1
        result =
          next.status === "ok"
            ? {
                status: "ok",
                page: {
                  ...next.page,
                  extra,
                  rows: [...rows, ...next.page.rows],
                },
              }
            : next
      }
      if (controller.signal.aborted) return
      setExtended(pages > 1)
      settle(result, (loaded, current) =>
        loaded.status === "ok"
          ? { status: "ready", page: loaded.page, more: "idle" }
          : current?.status === "ready"
            ? null
            : loaded
      )
    })()
    return () => controller.abort()
  }, [key, attempt, settle])

  const reload = React.useCallback(() => setAttempt((n) => n + 1), [])
  useRefreshOnReturn(() => {
    if (!extended) reload()
  })

  const loadMore = () => {
    if (state.status !== "ready" || state.more === "loading") return
    const { page } = state
    if (page.nextOffset === null) return
    setHeld({ key, value: { ...state, more: "loading" } })
    setExtended(true)
    void (async () => {
      const result = await latest
        .current(page.nextOffset ?? 0, new AbortController().signal)
        .catch((): PageLoad<Row, Extra> => ({ status: "error" }))
      settle(result, (loaded, current) => {
        // The list was read again, or is another list, since this page was asked for.
        if (current?.status !== "ready" || current.page !== page) return null
        return loaded.status === "ok"
          ? {
              status: "ready",
              page: {
                ...page,
                rows: [...page.rows, ...loaded.page.rows],
                nextOffset: loaded.page.nextOffset,
              },
              more: "idle",
            }
          : { ...current, more: "error" }
      })
    })()
  }

  return {
    state,
    reload,
    retry: () => {
      setHeld({ key, value: { status: "loading" } })
      reload()
    },
    loadMore,
  }
}
