"use client"

import * as React from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { Button } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { cn } from "@eido/ui/lib/utils"
import type { CoreApiMailList } from "@eido/schemas"
import { useRefreshMailCount } from "@/components/mail-count"
import { MailDetail } from "@/components/mail-detail"
import { MailChips, MailSearch } from "@/components/mail-filters"
import { MailGroups } from "@/components/mail-list"
import { FailedLine, unlockAgain } from "@/components/mail-parts"
import { useRefreshQueueCount } from "@/components/queue-count"
import { useReachability } from "@/components/reachability"
import { useKeydown } from "@/hooks/use-keydown"
import { usePasskeyEnrolled } from "@/hooks/use-passkey-enrolled"
import { setAskSeed } from "@/lib/ask-seed"
import { loadMail, type MailFailure } from "@/lib/mail/api"
import {
  filterParams,
  isFiltered,
  mailUrl,
  NO_FILTERS,
  readLocation,
  type MailFilters,
  type MailLocation,
} from "@/lib/mail/filters"
import { shortDay } from "@/lib/mail/labels"
import { itemDoc, itemKey, openItem, type OpenItem } from "@/lib/mail/open-item"
import { isShortcutEvent } from "@/lib/shortcuts"

/** How long typing rests before the list is read again. */
const TYPING_MS = 250
/** Where the list and the open item stand side by side: Tailwind's `lg`. */
const WIDE = "(min-width: 1024px)"

const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  window.addEventListener("popstate", listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener("popstate", listener)
  }
}

/** The address, read straight from the browser: it is written without a trip through the router. */
function useMailLocation(): [
  MailLocation,
  (next: MailLocation, how: "push" | "replace") => void,
] {
  // Also renders this page again when a link leads to another address of it.
  const params = useSearchParams()
  const search = React.useSyncExternalStore(
    subscribe,
    () => window.location.search,
    () => `?${params.toString()}`
  )
  const location = React.useMemo(
    () => readLocation(new URLSearchParams(search)),
    [search]
  )
  const go = React.useCallback(
    (next: MailLocation, how: "push" | "replace") => {
      const url = mailUrl(next)
      if (how === "push") window.history.pushState(null, "", url)
      else window.history.replaceState(null, "", url)
      for (const listener of listeners) listener()
    },
    []
  )
  return [location, go]
}

interface Loaded {
  query: string
  /** The last list that arrived; it stays on screen while another is read. */
  list: CoreApiMailList | null
  /** What the last list said there is to filter by, kept when a search fails. */
  known: CoreApiMailList | null
  failure: MailFailure | null
}

function useMail(filters: MailFilters): {
  loaded: Loaded | null
  busy: boolean
  reload: () => void
} {
  const query = filterParams(filters).toString()
  const [attempt, setAttempt] = React.useState(0)
  const [loaded, setLoaded] = React.useState<Loaded | null>(null)
  const [busy, setBusy] = React.useState(true)
  const last = React.useRef({ query, first: true })
  const reload = React.useCallback(() => setAttempt((n) => n + 1), [])

  const read = React.useEffectEvent(async (signal: AbortSignal) => {
    setBusy(true)
    const answer = await loadMail(filters, signal)
    if (signal.aborted) return
    if (!answer.ok && answer.reason === "unauthenticated") return unlockAgain()
    setBusy(false)
    setLoaded((before) => ({
      query,
      // A failed refresh keeps the list it could not renew; a failed search has none to show.
      list: answer.ok
        ? answer.value
        : before?.query === query
          ? before.list
          : null,
      known: answer.ok ? answer.value : (before?.known ?? null),
      failure: answer.ok ? null : answer.reason,
    }))
  })

  React.useEffect(() => {
    const controller = new AbortController()
    const typed = !last.current.first && last.current.query !== query
    last.current = { query, first: false }
    const timer = window.setTimeout(
      () => void read(controller.signal),
      typed ? TYPING_MS : 0
    )
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [query, attempt])

  React.useEffect(() => {
    window.addEventListener("focus", reload)
    return () => window.removeEventListener("focus", reload)
  }, [reload])

  return { loaded, busy, reload }
}

function ListSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-4 px-5 pt-3">
      {[0, 1, 2, 3, 4].map((row) => (
        <div key={row} className="flex flex-col gap-1.5">
          <Skeleton className="h-4 w-2/5" />
          <Skeleton className="h-4 w-4/5" />
        </div>
      ))}
    </div>
  )
}

const isEmpty = (list: CoreApiMailList) =>
  [
    list.needsReply,
    list.people,
    list.deadlines,
    list.others,
    list.notImportant,
  ].every((group) => group.length === 0)

/** The rows on screen, in order: a closed group has none. */
const listRows = () => [
  ...document.querySelectorAll<HTMLElement>("[data-mail-row]"),
]

export function MailView() {
  const router = useRouter()
  const [location, go] = useMailLocation()
  const { filters, doc } = location
  const { loaded, busy, reload } = useMail(filters)
  const refreshMailCount = useRefreshMailCount()
  const refreshQueueCount = useRefreshQueueCount()
  const signing = {
    offline: useReachability() === "unreachable",
    enrolled: usePasskeyEnrolled(),
  }
  const [now] = React.useState(() => new Date())
  // The item the owner is in. A reload may drop it from the list; its pane stays until they leave.
  const [held, setHeld] = React.useState<OpenItem | null>(null)
  const pane = React.useRef<HTMLDivElement>(null)

  const list = loaded?.list ?? null
  const known = loaded?.known ?? null
  const item =
    held !== null && itemDoc(held) === doc
      ? held
      : doc === null || list !== null || loaded?.failure != null
        ? openItem(list, doc)
        : null
  const openDoc = item === null ? null : itemDoc(item)
  const implicit = doc === null

  const change = (next: Partial<MailFilters>) =>
    go({ filters: { ...filters, ...next }, doc }, "replace")

  function open(next: OpenItem) {
    setHeld(next)
    if (itemDoc(next) !== doc)
      go({ filters, doc: itemDoc(next) }, doc === null ? "push" : "replace")
    requestAnimationFrame(() => {
      if (!window.matchMedia(WIDE).matches) window.scrollTo(0, 0)
      pane.current?.scrollTo?.(0, 0)
      document.getElementById("mail-title")?.focus({ preventScroll: true })
    })
  }

  /** Once the owner touches the pane, a reload of the list must not swap it for another. */
  function hold() {
    if (item === null || held === item) return
    setHeld(item)
    if (implicit) go({ filters, doc: itemDoc(item) }, "replace")
  }

  function focusRow(target: string | null) {
    listRows()
      .find((row) => row.dataset["mailRow"] === target)
      ?.focus()
  }

  function back() {
    const from = openDoc
    setHeld(null)
    go({ filters, doc: null }, "push")
    requestAnimationFrame(() => focusRow(from))
  }

  function ask() {
    const question = filters.q.trim()
    if (question === "") return
    setAskSeed({ question })
    router.push("/ask")
  }

  function changed() {
    reload()
    refreshMailCount()
    refreshQueueCount()
  }

  useKeydown((event) => {
    if (!isShortcutEvent(event)) return
    if (event.key === "Escape") {
      if (openDoc === null) return
      if (window.matchMedia(WIDE).matches) focusRow(openDoc)
      else if (!implicit) back()
      return
    }
    const step = event.key === "j" ? 1 : event.key === "k" ? -1 : 0
    if (step === 0) return
    const rows = listRows()
    if (rows.length === 0) return
    event.preventDefault()
    const focused = rows.findIndex((row) => row === document.activeElement)
    const from =
      focused === -1
        ? rows.findIndex((row) => row.dataset["mailRow"] === openDoc)
        : focused
    rows[Math.min(rows.length - 1, Math.max(0, from + step))]?.focus()
  })

  const failure = loaded?.failure ?? null
  const failureText =
    failure === "unreachable"
      ? "Can't reach Eido. Check that Tailscale is connected."
      : "Could not load your mail."

  return (
    <div className="-mx-4 -mt-4 flex flex-1 items-start md:-mx-8 md:-mt-6 md:-mb-12">
      <section
        aria-label="Mail list"
        className={cn(
          "w-full min-w-0 pt-5 pb-6 lg:sticky lg:top-0 lg:h-svh lg:w-[22rem] lg:shrink-0 lg:overflow-y-auto lg:border-r xl:w-[29.375rem]",
          doc !== null && "hidden lg:block"
        )}
      >
        <div className="px-5">
          <h1 className="text-xl font-bold">Mail</h1>
          <MailSearch filters={filters} onChange={change} onAsk={ask} />
          {known === null ? null : (
            <MailChips
              known={known}
              filters={filters}
              now={now}
              onChange={change}
            />
          )}
        </div>
        <p role="status" className="sr-only">
          {busy
            ? list === null
              ? "Loading your mail…"
              : "Updating the list…"
            : list !== null && !isEmpty(list)
              ? `${list.needsReply.length} to answer, ${list.people.length} from people, ${list.deadlines.length} with a date, ${list.totals.messages} others`
              : null}
        </p>
        {failure === null ? null : (
          <div className="px-5 py-3">
            <FailedLine onRetry={reload}>{failureText}</FailedLine>
          </div>
        )}
        {list === null ? (
          failure === null ? (
            <ListSkeleton />
          ) : null
        ) : isEmpty(list) ? (
          <div className="flex flex-col items-start gap-3 px-5 py-4">
            <p
              role="status"
              data-mail-empty
              className="text-sm text-muted-foreground"
            >
              {isFiltered(filters)
                ? "No mail matches."
                : list.since === null
                  ? "No mail yet."
                  : `No mail since ${shortDay(list.since, now)}.`}
            </p>
            {isFiltered(filters) ? (
              <Button
                variant="outline"
                className="min-h-11 md:min-h-8"
                onClick={() => change(NO_FILTERS)}
              >
                Clear the search
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            <MailGroups
              list={list}
              openDoc={openDoc}
              implicit={implicit}
              signing={signing}
              now={now}
              onOpen={open}
              onChanged={changed}
            />
            {list.truncated || list.since !== null ? (
              <p className="border-t border-border/60 px-5 pt-3 text-[12.5px] text-muted-foreground">
                {[
                  list.since === null
                    ? null
                    : `Since ${shortDay(list.since, now)}.`,
                  list.truncated ? "Only the newest 500 messages." : null,
                ]
                  .filter((part) => part !== null)
                  .join(" ")}
              </p>
            ) : null}
          </>
        )}
      </section>
      <div
        ref={pane}
        role="region"
        aria-label="Open message"
        onClickCapture={hold}
        onFocusCapture={hold}
        className={cn(
          "min-w-0 flex-1 lg:sticky lg:top-0 lg:h-svh lg:overflow-y-auto",
          implicit && "hidden lg:block"
        )}
      >
        {item === null ? null : (
          <MailDetail
            key={itemKey(item)}
            item={item}
            signing={signing}
            accounts={known?.accounts ?? []}
            from={mailUrl({ filters, doc: itemDoc(item) })}
            now={now}
            onBack={back}
            onChanged={changed}
          />
        )}
      </div>
    </div>
  )
}
