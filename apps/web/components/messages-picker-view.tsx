"use client"

import { Check, Minus, RefreshCw, Search } from "lucide-react"
import * as React from "react"
import {
  messagesScope,
  type GateMessagesAllowlist,
  type GateMessagesConversations,
} from "@eido/schemas"

import { Button } from "@eido/ui/components/button"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@eido/ui/components/input-group"
import { Skeleton } from "@eido/ui/components/skeleton"
import { Toggle } from "@eido/ui/components/toggle"
import { cn } from "@eido/ui/lib/utils"
import { ReadProblem } from "@/components/day-section"
import { InfoTip } from "@/components/info-tip"
import {
  ChangeBar,
  chatsText,
  LimitNote,
  NamesOffer,
  RowName,
  WaitingChip,
  type AskState,
} from "@/components/messages-parts"
import { useOpenThing, useThingTitle } from "@/components/things/context"
import { ProblemLine } from "@/components/trace-lines"
import { goToUnlock } from "@/lib/auth/unlock"
import { onConnectionsChanged } from "@/lib/connections"
import {
  allowlistOf,
  changeOf,
  changeText,
  choiceOf,
  differs,
  knowsWrittenTo,
  quickChoice,
  rowLabel,
  rowLocked,
  rowMatches,
  rowOpen,
  rowsOf,
  sameChoice,
  toggleRow,
  withoutPeople,
  type Choice,
  type MessagesRow,
  type QuickChoice,
  type RowOpen,
} from "@/lib/messages-choice"
import { loadConversations } from "@/lib/messages-conversations"
import {
  clearMessagesDraft,
  readMessagesDraft,
  reviewMessagesDraft,
  saveMessagesDraft,
} from "@/lib/messages-draft"
import { askForNames } from "@/lib/messages-setup"

/** Rows drawn at first and with each "Show more"; the search always looks through all of them. */
export const ROWS_AT_ONCE = 100

type Mark = "opening" | "closing" | null

const MARKS = { opening: "Opening", closing: "Closing" } as const

const CHECKED = { all: true, some: "mixed", none: false } as const

/** One row is one checkbox, as tall as a thumb, that opens or closes every chat of the row. */
const PickerRow = React.memo(function PickerRow({
  row,
  open,
  mark,
  locked,
  now,
  onToggle,
}: {
  row: MessagesRow
  open: RowOpen
  mark: Mark
  locked: boolean
  now: Date
  onToggle: (row: MessagesRow) => void
}) {
  const detail = React.useId()
  return (
    <li>
      <button
        type="button"
        role="checkbox"
        aria-checked={CHECKED[open]}
        aria-label={rowLabel(row)}
        aria-describedby={detail}
        disabled={locked}
        onClick={() => onToggle(row)}
        className="flex min-h-14 w-full items-center gap-3 rounded-md py-2.5 text-left outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-60"
      >
        <span
          aria-hidden
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded-[5px] border",
            open === "none"
              ? "border-transparent bg-input/90"
              : "border-primary bg-primary text-primary-foreground"
          )}
        >
          {open === "all" ? <Check className="size-3.5" /> : null}
          {open === "some" ? <Minus className="size-3.5" /> : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-x-4 gap-y-0.5 @lg:flex-row @lg:items-center @lg:justify-between">
          <RowName row={row} />
          <span
            id={detail}
            className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
          >
            <span>
              {chatsText(row.chats, now)}
              {open === "some" ? " · partly open" : ""}
            </span>
            {mark === null ? null : <WaitingChip>{MARKS[mark]}</WaitingChip>}
          </span>
        </span>
      </button>
    </li>
  )
})

/** People or groups: how many are open, and their rows a hundred at a time. */
function RowSection({
  title,
  rows,
  found,
  openOf,
  ...row
}: {
  title: string
  /** Every row of the kind; the heading counts these. */
  rows: readonly MessagesRow[]
  /** The rows that fit the search. */
  found: readonly MessagesRow[]
  openOf: ReadonlyMap<string, RowOpen>
  marks: ReadonlyMap<string, Mark>
  lockedOf: (row: MessagesRow, open: RowOpen) => boolean
  now: Date
  onToggle: (row: MessagesRow) => void
}) {
  const { marks, lockedOf, now, onToggle } = row
  const heading = React.useId()
  const [shown, setShown] = React.useState(ROWS_AT_ONCE)
  const list = React.useRef<HTMLUListElement>(null)
  const focusAt = React.useRef<number | null>(null)
  // "Show more" may leave the page with its last press, so focus goes on to the first new row.
  React.useEffect(() => {
    if (focusAt.current === null) return
    list.current?.children[focusAt.current]?.querySelector("button")?.focus()
    focusAt.current = null
  }, [shown])
  if (found.length === 0) return null
  const open = rows.filter((r) => openOf.get(r.key) !== "none").length
  return (
    <section aria-labelledby={heading} className="flex flex-col gap-2">
      <h3
        id={heading}
        className="flex items-baseline justify-between gap-2 text-sm font-medium"
      >
        {title}
        <span className="font-normal text-muted-foreground">
          {open} of {rows.length} open
        </span>
      </h3>
      <ul ref={list} className="flex flex-col divide-y">
        {found.slice(0, shown).map((r) => {
          const state = openOf.get(r.key) ?? "none"
          return (
            <PickerRow
              key={r.key}
              row={r}
              open={state}
              mark={marks.get(r.key) ?? null}
              locked={lockedOf(r, state)}
              now={now}
              onToggle={onToggle}
            />
          )
        })}
      </ul>
      {found.length > shown ? (
        <Button
          type="button"
          variant="outline"
          className="min-h-11 self-center"
          onClick={() => {
            focusAt.current = shown
            setShown(shown + ROWS_AT_ONCE)
          }}
        >
          Show {Math.min(ROWS_AT_ONCE, found.length - shown)} more
        </Button>
      ) : null}
    </section>
  )
}

const QUICK: readonly { id: Exclude<QuickChoice, "none">; label: string }[] = [
  { id: "everyone", label: "Everyone I’ve written to" },
  { id: "month", label: "In my contacts, last 30 days" },
  { id: "year", label: "In my contacts, last year" },
]

/** The quick choices: each sets the people, and a second press takes them off again. */
function QuickChoices({
  choice,
  entries,
  rows,
  anyOpen,
  now,
  onChoose,
}: {
  choice: Choice
  entries: GateMessagesConversations["conversations"]
  rows: readonly MessagesRow[]
  anyOpen: boolean
  now: Date
  onChoose: (choice: Choice) => void
}) {
  const canFollow = knowsWrittenTo(entries)
  return (
    <div
      role="group"
      aria-label="Quick choices"
      className="flex flex-wrap gap-2"
    >
      {QUICK.map(({ id, label }) => {
        const set = quickChoice(id, choice, rows, now)
        const on = id === "everyone" ? choice.everyone : sameChoice(choice, set)
        const useful =
          id === "everyone"
            ? canFollow
            : set.picked.size > withoutPeople(choice, rows).picked.size
        return on || useful ? (
          <Toggle
            key={id}
            variant="outline"
            className="min-h-11 rounded-full px-3"
            pressed={on}
            onPressedChange={(pressed) =>
              onChoose(pressed ? set : withoutPeople(choice, rows))
            }
          >
            {on ? <Check aria-hidden /> : null}
            {label}
          </Toggle>
        ) : null
      })}
      <Button
        type="button"
        variant="outline"
        className="min-h-11 rounded-full px-3"
        disabled={!anyOpen && !choice.everyone}
        onClick={() => onChoose(quickChoice("none", choice, rows, now))}
      >
        None
      </Button>
    </div>
  )
}

/**
 * Chooses whom eido reads: search, quick choices, a row per person and per group, and the change
 * being made. It holds the edit and hands it out; nothing is open before the review is signed.
 */
export function MessagesPicker({
  data,
  draft,
  now,
  names = "idle",
  onDraft,
  onNames,
  onReview,
}: {
  data: GateMessagesConversations
  /** An edit kept from before; the signed choice when there is none. */
  draft?: GateMessagesAllowlist
  now: Date
  names?: AskState
  /** The edit after each change; undefined once it is the signed choice again. Keep it stable. */
  onDraft: (next: GateMessagesAllowlist | undefined) => void
  onNames: () => void
  onReview: (next: GateMessagesAllowlist) => void
}) {
  const { conversations: entries, allowlist: signed } = data
  const [choice, setChoice] = React.useState(() => choiceOf(draft ?? signed))
  const [query, setQuery] = React.useState("")
  const search = React.useDeferredValue(query)
  const rows = React.useMemo(() => rowsOf(entries), [entries])

  const { next, scope, change, openOf, marks } = React.useMemo(() => {
    const next = allowlistOf(choice, entries, signed)
    const scope = messagesScope(
      next,
      entries.map((entry) => entry.conversation)
    )
    const change = changeOf(signed, next, entries, rows)
    return {
      next,
      scope,
      change,
      openOf: new Map(rows.map((row) => [row.key, rowOpen(row, scope)])),
      marks: new Map<string, Mark>([
        ...change.closes.map(({ row }) => [row.key, "closing"] as const),
        ...change.opens.map(({ row }) => [row.key, "opening"] as const),
      ]),
    }
  }, [choice, entries, rows, signed])
  const changed = differs(change)

  React.useEffect(() => {
    onDraft(changed ? next : undefined)
  }, [changed, next, onDraft])

  const toggle = React.useCallback(
    (row: MessagesRow) =>
      setChoice((current) => toggleRow(current, row, entries)),
    [entries]
  )

  const found = rows.filter((row) => rowMatches(row, search))
  const section = {
    openOf,
    marks,
    lockedOf: (row: MessagesRow, open: RowOpen) => rowLocked(choice, row, open),
    now,
    onToggle: toggle,
  }
  return (
    <div className="@container flex flex-col gap-4">
      <InputGroup className="min-h-11">
        <InputGroupAddon>
          <Search aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          aria-label="Search names, numbers and groups"
          placeholder="Search"
          autoComplete="off"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </InputGroup>
      <QuickChoices
        choice={choice}
        entries={entries}
        rows={rows}
        anyOpen={scope.size > 0}
        now={now}
        onChoose={setChoice}
      />
      {choice.everyone ? (
        <div className="flex items-center gap-1.5 text-sm">
          <p data-region="messages-rule">People you write to later open too.</p>
          <InfoTip label="What closing someone covers">
            It keeps that one number or address closed. Another one of the same
            person can still open.
          </InfoTip>
        </div>
      ) : null}
      <LimitNote count={scope.size} everyone={choice.everyone} />
      <NamesOffer contacts={data.contacts} state={names} onAsk={onNames} />
      <RowSection
        title="People"
        rows={rows.filter((row) => !row.group)}
        found={found.filter((row) => !row.group)}
        {...section}
      />
      <RowSection
        title="Groups"
        rows={rows.filter((row) => row.group)}
        found={found.filter((row) => row.group)}
        {...section}
      />
      <p role="status" className="text-sm text-muted-foreground empty:hidden">
        {found.length === 0 ? `Nothing matches “${search.trim()}”.` : ""}
      </p>
      <ChangeBar label="Your change">
        <p
          role="status"
          data-region="messages-changes"
          className="min-w-0 flex-1 text-sm"
        >
          {changeText(change)}
        </p>
        {changed ? (
          <Button
            type="button"
            variant="ghost"
            className="min-h-11"
            onClick={() => setChoice(choiceOf(signed))}
          >
            Discard
          </Button>
        ) : null}
        <Button
          type="button"
          className="min-h-11"
          disabled={!changed}
          onClick={() => onReview(next)}
        >
          Review
        </Button>
      </ChangeBar>
    </div>
  )
}

type PickerLoad =
  | { status: "loading" }
  | { status: "empty" }
  | { status: "no-access" }
  | { status: "unreachable" }
  | {
      status: "ready"
      data: GateMessagesConversations
      draft: GateMessagesAllowlist | undefined
      /** Which edit the picker holds: another one starts it again from the kept choice. */
      edit: number
    }

/** Reads the conversations and keeps the edit in this tab. */
function useMessagesPicker(savedBefore: boolean) {
  const [state, setState] = React.useState<PickerLoad>({ status: "loading" })
  const [saved, setSaved] = React.useState(savedBefore)
  const [names, setNames] = React.useState<AskState>("idle")
  const [attempt, setAttempt] = React.useState({ count: 0, edit: 0 })

  React.useEffect(() => {
    const controller = new AbortController()
    const { edit } = attempt
    void loadConversations(controller.signal).then((load) => {
      if (controller.signal.aborted) return
      if (load.status === "expired") return goToUnlock()
      if (load.status !== "ready")
        // A read behind rows already on screen leaves them there.
        return setState((current) =>
          current.status === "ready" ? current : { status: load.status }
        )
      if (load.value.conversations.length === 0)
        return setState({ status: "empty" })
      setState({
        status: "ready",
        data: load.value,
        draft: readMessagesDraft(),
        edit,
      })
    })
    return () => controller.abort()
  }, [attempt])

  // A choice signed or cancelled in the review starts the edit here again.
  React.useEffect(
    () =>
      onConnectionsChanged(() => {
        setSaved(false)
        setAttempt(({ count, edit }) => ({ count: count + 1, edit: edit + 1 }))
      }),
    []
  )

  /** Reads again and leaves the edit as it is. */
  const read = React.useCallback(
    () => setAttempt(({ count, edit }) => ({ count: count + 1, edit })),
    []
  )
  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    read()
  }, [read])

  const onDraft = React.useCallback(
    (next: GateMessagesAllowlist | undefined) => {
      if (next === undefined) return clearMessagesDraft()
      saveMessagesDraft(next)
      setSaved(false)
    },
    []
  )

  const onNames = React.useCallback(() => {
    setNames("asking")
    void askForNames().then((answer) => {
      if (answer.status === "expired") return goToUnlock()
      if (answer.status === "failed") return setNames("failed")
      setNames("idle")
      const { contacts } = answer.setup
      if (contacts === "granted") return read()
      setState((current) =>
        current.status === "ready"
          ? { ...current, data: { ...current.data, contacts } }
          : current
      )
    })
  }, [read])

  return { state, saved, names, retry, onDraft, onNames }
}

function SkeletonRows() {
  return (
    <div
      role="status"
      aria-label="Loading conversations"
      aria-busy="true"
      className="flex flex-col gap-2"
    >
      {Array.from({ length: 5 }, (_, index) => (
        <Skeleton key={index} className="h-14 w-full" />
      ))}
    </div>
  )
}

function ReaderAlert({
  title,
  actionLabel,
  onAction,
  children,
}: {
  title: string
  actionLabel: string
  onAction: () => void
  children?: React.ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <ProblemLine>
        <strong className="font-medium">{title}</strong>
        {children === undefined ? null : <> {children}</>}
      </ProblemLine>
      <Button variant="outline" className="min-h-11" onClick={onAction}>
        <RefreshCw aria-hidden />
        {actionLabel}
      </Button>
    </div>
  )
}

/** The choice of whom eido reads, at full size. */
export function MessagesPickerView({
  saved: savedBefore = false,
}: {
  /** The owner just confirmed a choice: says so once. */
  saved?: boolean
}) {
  const { state, saved, names, retry, onDraft, onNames } =
    useMessagesPicker(savedBefore)
  const open = useOpenThing()
  const [now] = React.useState(() => new Date())
  useThingTitle("Who eido reads")
  switch (state.status) {
    case "loading":
      return <SkeletonRows />
    case "empty":
      return (
        <p role="status" className="text-sm text-muted-foreground">
          No conversations on this Mac.
        </p>
      )
    case "no-access":
      return (
        <ReaderAlert
          title="Full Disk Access is missing."
          actionLabel="Check again"
          onAction={retry}
        >
          Turn on eido-messages-reader on the Mac, in System Settings › Privacy
          &amp; Security.
        </ReaderAlert>
      )
    case "unreachable":
      return (
        <ReadProblem
          text="The Messages reader on the Mac is not answering."
          onRetry={retry}
        />
      )
    case "ready":
      return (
        <>
          {saved ? (
            <p role="status" data-region="messages-saved" className="text-sm">
              Your choice is in use.
            </p>
          ) : null}
          <MessagesPicker
            key={state.edit}
            data={state.data}
            draft={state.draft}
            now={now}
            names={names}
            onDraft={onDraft}
            onNames={onNames}
            onReview={(next) => {
              reviewMessagesDraft(next)
              open("messages-review", {}, { full: true })
            }}
          />
        </>
      )
  }
}
