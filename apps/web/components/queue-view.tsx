"use client"

import * as React from "react"
import Link from "next/link"
import { ChevronDown, ChevronRight, CircleAlert } from "lucide-react"

import { Button, buttonVariants } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { goToUnlock } from "@/components/approval-parts"
import { ReadProblem } from "@/components/day-section"
import { Exact, ExactTitle } from "@/components/exact"
import { InjectionFlag } from "@/components/injection-flag"
import { MailSignals } from "@/components/mail-signals"
import { ApprovalCard, type Decision } from "@/components/queue-approval"
import { QueueBatch } from "@/components/queue-batch"
import {
  LapsedFold,
  ProposeAgain,
  RowWithAgain,
  type AgainHandlers,
} from "@/components/queue-lapsed"
import { useReachability } from "@/components/reachability"
import { usePasskeyEnrolled } from "@/hooks/use-passkey-enrolled"
import {
  useOpenThing,
  useThingTitle,
  type ThingSize,
} from "@/components/things/context"
import {
  Dot,
  FlowLine,
  RestMark,
  ThingRow,
  type Mark,
} from "@/components/things/marks"
import { OutcomeLine } from "@/components/trace-lines"
import { UndoControl } from "@/components/undo-control"
import { useCardKeys } from "@/hooks/use-card-keys"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useThingsTodos } from "@/hooks/use-things-todos"
import { useStillFirst } from "@/hooks/use-second-press"
import { useWorkChanged } from "@/hooks/use-work-changed"
import { CLOSED_TEXT, ruleOf } from "@/lib/access/stop"
import { loadAudit } from "@/lib/activity"
import { queueBanner, RUNNING_TEXT } from "@/lib/exec-outcome"
import { askedBriefly, askedText } from "@/lib/queue/acts"
import { loadQueue } from "@/lib/queue/api"
import { canBatch as enoughToBatch, CLEARING_TEXT } from "@/lib/queue/batch"
import type { Waiting } from "@/lib/queue/batch-stop"
import { hasFocus, isKeyForCard, mayTakeFocus } from "@/lib/card-keys"
import {
  canProposeAgain,
  lapsedText,
  type LapsedIntent,
} from "@/lib/queue/lapsed"
import type { ThingsTodos } from "@/lib/queue/todos"
import {
  describeKind,
  kindAction,
  pendingWords,
  type PendingIntent,
} from "@/lib/today"

type ListState =
  | { status: "loading" }
  | { status: "unreachable" }
  | ({ status: "ready" } & Waiting)

/**
 * The waiting list. A decision that starts (`held`) drops a read on its way, which predates it; it
 * is made again once that is over.
 */
function useQueue(held: boolean) {
  const [state, setState] = React.useState<ListState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  /** When the list on screen was read: "Today" is counted from it, and the offline notice names it. */
  const [loadedAt, setLoadedAt] = React.useState(() => new Date())
  const reading = React.useRef<AbortController>(null)
  const dropped = React.useRef(false)
  React.useEffect(() => {
    const controller = new AbortController()
    reading.current = controller
    void loadQueue(controller.signal).then((result) => {
      if (controller.signal.aborted) return
      reading.current = null
      if (!result.ok && result.status === 401) return goToUnlock()
      if (result.ok) setLoadedAt(new Date())
      setState(
        keepShown<ListState>(
          result.ok
            ? {
                status: "ready",
                intents: result.value,
                ...(result.total === undefined ? {} : { total: result.total }),
                ...(result.lapsed === undefined
                  ? {}
                  : { lapsed: result.lapsed }),
              }
            : { status: "unreachable" }
        )
      )
    })
    return () => controller.abort()
  }, [attempt])
  const reload = React.useCallback(() => {
    setState({ status: "loading" })
    setAttempt((n) => n + 1)
  }, [])
  React.useEffect(() => {
    if (held) {
      dropped.current = reading.current !== null
      reading.current?.abort()
    } else if (dropped.current) {
      dropped.current = false
      setAttempt((n) => n + 1)
    }
  }, [held])
  return {
    state,
    loadedAt,
    reload,
    /** Reads again behind the rows on screen, which stay if the read fails. */
    refresh: () => setAttempt((n) => n + 1),
    /** What was just read somewhere else, in place of the rows on screen. */
    show: (waiting: Waiting) => setState({ status: "ready", ...waiting }),
    remove: (id: string) =>
      setState((current) =>
        current.status === "ready"
          ? {
              ...current,
              intents: current.intents.filter((intent) => intent.id !== id),
              ...(current.total === undefined
                ? {}
                : { total: current.total - 1 }),
            }
          : current
      ),
  }
}

const clock = (date: Date) =>
  new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(date)

/** A proposal the owner just decided: it keeps its place in the list and says what happened. */
type Decided = { intent: PendingIntent; decision: Decision; at: Date }

/** What became of a decision, in one line; `alert` when an approved write did not run. */
function outcomeOf({ intent, decision, at }: Decided): {
  mark: Mark
  text: string
  alert: boolean
} {
  if (decision.kind === "already-decided")
    return { mark: "past", text: "Already decided", alert: false }
  if (decision.kind === "lapsed")
    return { mark: "past", text: lapsedText(decision.why), alert: false }
  if (decision.kind === "let-go")
    return {
      mark: "stopped",
      text: CLOSED_TEXT,
      alert: false,
    }
  if (decision.kind === "turned-down")
    return {
      mark: "stopped",
      text: decision.act.sends
        ? "Turned down. Nothing was sent."
        : "Turned down. Nothing changed.",
      alert: false,
    }
  if (decision.execution === "running")
    return {
      mark: "past",
      text: intent.kind === "email.sort" ? CLEARING_TEXT : RUNNING_TEXT,
      alert: false,
    }
  const banner = queueBanner(decision.execution, intent.kind)
  if (banner !== null)
    return { mark: "stopped", text: banner.text, alert: true }
  return {
    mark: "so",
    // Without a word on the write, only the approval is certain.
    text: `${decision.execution === "executed" ? decision.act.done : "Approved"}, ${clock(at)}`,
    alert: false,
  }
}

/** Undo for a write that just ran, when the gate says there is one. */
function UndoDone({ intentId, name }: { intentId: string; name: string }) {
  const changed = useWorkChanged()
  const [projection, setProjection] = React.useState<
    "available" | "done" | "none"
  >("none")
  const [reads, setReads] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    void loadAudit(controller.signal, { view: "actions" }).then((load) => {
      if (controller.signal.aborted || load.status !== "ready") return
      setProjection(
        load.entries.find(
          (entry) => entry.target === intentId && entry.undo !== "none"
        )?.undo ?? "none"
      )
    })
    return () => controller.abort()
  }, [intentId, reads])
  const settled = React.useCallback(() => {
    setReads((n) => n + 1)
    changed()
  }, [changed])
  return (
    <UndoControl
      executionId={intentId}
      name={name}
      projection={projection}
      cameUp
      onSettled={settled}
      onSignedOut={goToUnlock}
    />
  )
}

function DecidedRow({ item, latest }: { item: Decided; latest: boolean }) {
  const openThing = useOpenThing()
  const { mark, text, alert } = outcomeOf(item)
  const { intent, decision } = item
  const rule =
    decision.kind === "let-go"
      ? ruleOf({ kind: intent.kind, party: decision.party })
      : undefined
  return (
    <div data-decided={intent.id} className="flex flex-col gap-2 py-1.5">
      <ThingRow
        mark={<Dot mark={mark} />}
        title={<ExactTitle>{decision.title}</ExactTitle>}
        detail={
          <span role={latest ? (alert ? "alert" : "status") : undefined}>
            <Exact>{text}</Exact>
          </span>
        }
      >
        {alert || decision.kind === "already-decided" ? (
          <Button
            variant="outline"
            className="min-h-11 @md:pointer-fine:min-h-9"
            onClick={() =>
              openThing("done", {
                intent:
                  decision.kind === "approved" ? decision.intentId : intent.id,
              })
            }
          >
            {alert ? "See why" : "What happened"}
          </Button>
        ) : null}
        {rule === undefined ? null : (
          <Link
            href={rule.href}
            className={buttonVariants({
              variant: "outline",
              className: "min-h-11 @md:pointer-fine:min-h-9",
            })}
          >
            {rule.label}
          </Link>
        )}
        {decision.kind === "approved" &&
        decision.execution === "running" &&
        intent.kind === "email.sort" ? (
          <Button
            variant="outline"
            className="min-h-11 @md:pointer-fine:min-h-9"
            onClick={() => openThing("inbox")}
          >
            See progress
          </Button>
        ) : null}
        {decision.kind === "approved" && decision.execution === "executed" ? (
          <UndoDone intentId={decision.intentId} name={decision.title} />
        ) : null}
      </ThingRow>
      {latest && decision.kind === "approved" ? (
        <FlowLine from="You" to={decision.act.to} mark={mark} waited />
      ) : null}
    </div>
  )
}

/** One line for a waiting proposal: what it is and who asked. It opens in place. */
function WaitingRow({
  intent,
  title,
  detail,
  open,
  staysOpen,
  onToggle,
}: {
  intent: PendingIntent
  title: string
  detail: string
  open: boolean
  /** Full size always shows one, so a press on the open row closes nothing. */
  staysOpen: boolean
  onToggle: () => void
}) {
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <div className="flex flex-col">
      <button
        type="button"
        data-queue-row={intent.id}
        aria-expanded={open}
        aria-controls={open ? `card-${intent.id}` : undefined}
        aria-disabled={open && staysOpen ? true : undefined}
        onClick={onToggle}
        className="flex min-h-12 w-full items-center gap-3 rounded-lg py-1.5 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/30 @3xl:px-2 @3xl:aria-expanded:bg-muted [&_[data-row-title]]:underline-offset-4 [&:hover_[data-row-title]]:underline"
      >
        <Dot mark="waits" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span data-row-title className="font-medium break-words">
            <ExactTitle>{title}</ExactTitle>
          </span>
          {detail === "" ? null : (
            <span className="text-sm break-words text-muted-foreground">
              <Exact>{detail}</Exact>
            </span>
          )}
        </span>
        <Chevron
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground @3xl:hidden"
        />
      </button>
      {!open && (intent.injection || intent.messageSha256) ? (
        <div className="flex flex-col pl-7 [&>:not(.sr-only)]:mb-2">
          <InjectionFlag injection={intent.injection} />
          {intent.messageSha256 ? (
            <MailSignals
              key={intent.messageSha256}
              sha256={intent.messageSha256}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** How many waiting rows a card shows before "N more" opens it full size. */
const CARD_ROWS = 5
/** How many of the latest decisions stay in the list, so it does not grow with the work done. */
const DECIDED_ROWS = 3

/**
 * Its title, and under it the rest with who asked, and when if not today. Once it is open, the approval under it
 * says who asked and shows the address whole, or for a reading the document and how sure eido is.
 */
function rowWords(
  intent: PendingIntent,
  now: Date,
  todos: ThingsTodos,
  read: ReadonlyMap<string, string>,
  open = false
): { title: string; detail: string; asked: string } {
  const { title, address, about } = pendingWords(
    intent,
    todos,
    read.get(intent.id),
    kindAction
  )
  const asked = askedText(intent, now)
  if (open && intent.kind === "confirm.field")
    return { title: read.get(intent.id) ?? title, asked, detail: "" }
  const detail = open
    ? about
    : [
        ...(address === undefined ? [] : [address]),
        ...about,
        askedBriefly(intent, now),
      ]
  return { title, asked, detail: detail.join(" · ") }
}

const NONE: readonly PendingIntent[] = []
const NONE_LAPSED: readonly LapsedIntent[] = []

/**
 * What waits for the owner, oldest first, one open at a time. A card holds a few rows and opens
 * the one in place; full size lists all of them, beside the open one where there is room.
 */
export function QueueView({
  initialId,
  size = "card",
}: {
  initialId?: string
  size?: ThingSize
}) {
  const [deciding, setDeciding] = React.useState(false)
  const [batching, setBatching] = React.useState(false)
  const held = deciding || batching
  const { state, loadedAt: now, reload, refresh, show, remove } = useQueue(held)
  const openThing = useOpenThing()
  const passkeyEnrolled = usePasskeyEnrolled()
  const offline = useReachability() === "unreachable"
  /** Undefined opens the first; null is the owner having closed them all. */
  const [selectedId, setSelectedId] = React.useState<string | null | undefined>(
    initialId
  )
  /** The one the owner went to; what is open else came up by itself. */
  const [picked, setPicked] = React.useState<string | null>(initialId ?? null)
  const [decided, setDecided] = React.useState<readonly Decided[]>([])
  /** What an edit whose signature did not complete says; the proposal still waits. */
  const [notice, setNotice] = React.useState<string | null>(null)
  const [read, setRead] = React.useState<ReadonlyMap<string, string>>(
    () => new Map()
  )
  /** Undefined shows what lapsed only when a link led to one of them. */
  const [lapsedOpen, setLapsedOpen] = React.useState<boolean>()
  const root = React.useRef<HTMLDivElement>(null)
  /** The one shown next takes the focus, because the open one goes away with it. */
  const refocus = React.useRef(false)

  // A list the gate made before it took a decision still has that one.
  const intents =
    state.status === "ready"
      ? state.intents.filter(
          ({ id }) => !decided.some(({ intent }) => intent.id === id)
        )
      : NONE
  const allLapsed =
    (state.status === "ready" ? state.lapsed : undefined) ?? NONE_LAPSED
  const todos = useThingsTodos(intents, held)
  const count = intents.length
  /** The gate lists the newest; the rest come up as these are decided. */
  const total = Math.max(
    state.status === "ready" ? (state.total ?? 0) : 0,
    count
  )
  useThingTitle(
    state.status !== "ready"
      ? null
      : count === 0
        ? "Nothing is waiting"
        : `${String(total)} waiting for you`
  )

  const full = size === "full"
  // The one a link named, or the one open when they left, lapsed: its row below says why, and in
  // a card nothing else opens above it.
  const named = intents.some((intent) => intent.id === selectedId)
    ? undefined
    : allLapsed.find((item) => item.id === selectedId)
  // It is no longer waiting for another reason: say so before another stands in its place.
  const gone =
    typeof selectedId === "string" &&
    state.status === "ready" &&
    named === undefined &&
    !intents.some((intent) => intent.id === selectedId)
  const selected =
    selectedId === null || (named !== undefined && !full)
      ? undefined
      : (intents.find((intent) => intent.id === selectedId) ?? intents[0])
  const stillFirst = useStillFirst(
    state.status !== "ready"
      ? undefined
      : batching
        ? null
        : (selected?.id ?? null)
  )
  const readAgain = () => {
    if (selected !== undefined) setSelectedId(selected.id)
    refresh()
  }
  useRefreshOnReturn(
    () => {
      setDecided([])
      setLapsedOpen((open) => open || undefined)
      readAgain()
    },
    { paused: held }
  )
  const changed = useWorkChanged(readAgain, { paused: held })

  const isKey = (event: KeyboardEvent) =>
    !batching && isKeyForCard(event, root.current)
  const keys = useCardKeys(root, "j k a c e r s Enter Escape", (event) => {
    if (intents.length === 0 || batching) return
    const step = event.key === "j" ? 1 : event.key === "k" ? -1 : 0
    if (step !== 0) {
      event.preventDefault()
      const next =
        selected === undefined
          ? 0
          : Math.min(
              intents.length - 1,
              Math.max(0, intents.indexOf(selected) + step)
            )
      if (intents[next] === selected) return
      // The open one goes away with the focus that was in it.
      refocus.current =
        root.current
          ?.querySelector("article")
          ?.contains(document.activeElement) === true
      setPicked(intents[next]?.id ?? null)
      setSelectedId(intents[next]?.id)
    } else if (
      event.key === "Escape" &&
      selected &&
      // Full size, Escape closes the layer.
      root.current?.closest('[role="dialog"]') === null
    ) {
      root.current
        ?.querySelector<HTMLElement>(`[data-queue-row="${selected.id}"]`)
        ?.focus()
    }
  })

  // After a decision or a skip the open one is gone: move the focus to the next, or to the line
  // that says nothing waits, so a keyboard or screen-reader user keeps their place.
  const pendingRefocusId = React.useRef<string | null>(null)
  const clearMessage = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    if (state.status !== "ready") return
    if (!refocus.current && !pendingRefocusId.current) return
    if (pendingRefocusId.current) {
      if (selected?.id !== pendingRefocusId.current && state.intents.length > 0)
        return
      pendingRefocusId.current = null
    }
    const target = selected
      ? root.current?.querySelector<HTMLElement>(`[id="card-${selected.id}"]`)
      : clearMessage.current
    if (!target) return
    refocus.current = false
    if (mayTakeFocus(root.current)) target.focus()
  }, [state, selected])

  /** The one after `id` in the list, then round to the first. Undefined when nothing else waits. */
  const nextAfter = (id: string) =>
    intents.length > 1
      ? intents[
          (intents.findIndex((intent) => intent.id === id) + 1) % intents.length
        ]?.id
      : undefined

  const decide = (intent: PendingIntent, decision: Decision) => {
    // One can lapse as it opens, which is nothing the owner did: then the focus moves only from here.
    refocus.current =
      decision.kind !== "lapsed" ||
      (root.current !== null && hasFocus(root.current))
    setNotice(null)
    // A payload that holds only a to-do's id has no name for it; the row has the one Things gave.
    const title =
      decision.title === kindAction(intent.kind) ||
      decision.title === describeKind(intent.kind)
        ? rowWords(intent, now, todos, read).title
        : decision.title
    setDecided((current) => [
      ...current.slice(1 - DECIDED_ROWS),
      { intent, decision: { ...decision, title }, at: new Date() },
    ])
    remove(intent.id)
    changed()
    setPicked(null)
    setSelectedId(nextAfter(intent.id))
  }

  const replaced = (id: string, text: string) => {
    pendingRefocusId.current = id
    setNotice(text)
    setPicked(null)
    setSelectedId(id)
    reload()
    changed()
  }

  /** What a lapsed one leaves behind here goes, since another proposal took its place. */
  const forget = (id: string) =>
    setDecided((current) =>
      current.filter(
        ({ decision }) => decision.kind !== "lapsed" || decision.intentId !== id
      )
    )
  const againFor = (id: string): AgainHandlers => ({
    onProposed: (intentId) => {
      forget(id)
      replaced(intentId, "Proposed again.")
    },
    onOver: (why) => {
      forget(id)
      refocus.current = true
      setNotice(why)
      refresh()
      changed()
    },
  })

  const skip = (id: string) => {
    refocus.current = true
    setPicked(null)
    setSelectedId(nextAfter(id))
  }

  const canBatch = enoughToBatch(intents, passkeyEnrolled !== false)

  const closeBatch = () => {
    setBatching(false)
    setSelectedId(undefined)
    setNotice(null)
    setDecided([])
    refocus.current = true
    reload()
    changed()
  }

  // One that lapsed just now stands where it waited, not in the fold too.
  const lapsed = allLapsed.filter(
    ({ id }) =>
      !decided.some(
        ({ decision }) => decision.kind === "lapsed" && decision.intentId === id
      )
  )
  const rows = [
    ...intents
      .filter(
        (intent, index) => full || index < CARD_ROWS || intent === selected
      )
      .map((intent) => ({ at: intent.createdAt, intent, item: undefined })),
    ...decided.map((item) => ({
      at: item.intent.createdAt,
      intent: item.intent,
      item,
    })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const listed = rows.filter(({ item }) => item === undefined).length
  const hidden = full ? 0 : total - listed
  const latest = decided.at(-1)
  const lapsedAgain = (decision: Decision) =>
    decision.kind === "lapsed" && canProposeAgain(decision.why) ? (
      <ProposeAgain
        intentId={decision.intentId}
        title={decision.title}
        {...againFor(decision.intentId)}
      />
    ) : null

  return (
    <div
      ref={root}
      {...keys}
      tabIndex={-1}
      className="@container flex min-w-0 flex-col gap-3 outline-none"
    >
      {state.status === "loading" ? (
        <>
          <p role="status" className="sr-only">
            Loading what waits for you…
          </p>
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </>
      ) : null}
      {state.status === "unreachable" ? (
        <ReadProblem
          text="Couldn't load what waits for you."
          onRetry={reload}
        />
      ) : null}
      {notice !== null ? (
        <OutcomeLine icon={<CircleAlert />}>{notice}</OutcomeLine>
      ) : null}
      {gone && !batching ? (
        <div className="flex flex-wrap items-center gap-x-3">
          <OutcomeLine icon={<CircleAlert />}>
            That one is no longer waiting.
          </OutcomeLine>
          <Button
            variant="ghost"
            className="min-h-11 @md:pointer-fine:min-h-8"
            onClick={() => openThing("done", { intent: selectedId })}
          >
            What happened
          </Button>
        </div>
      ) : null}
      {offline && count > 0 ? (
        <OutcomeLine icon={<CircleAlert />}>
          Can&apos;t reach your Mac, so nothing here can be approved. This is
          from {clock(now)}.
        </OutcomeLine>
      ) : null}
      {batching ? (
        <QueueBatch
          intents={intents}
          now={now}
          todos={todos}
          offline={offline}
          passkey={passkeyEnrolled !== false}
          onSettled={(approved) => {
            for (const id of approved) remove(id)
            if (approved.length === 0) refresh()
            changed()
          }}
          onWaiting={(waiting) => {
            show(waiting)
            changed()
          }}
          onClose={closeBatch}
          onUnauthenticated={goToUnlock}
        />
      ) : rows.length > 0 ? (
        <ul
          className="flex flex-col divide-y @3xl:data-full:grid @3xl:data-full:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] @3xl:data-full:gap-x-6 @3xl:data-full:divide-y-0"
          data-full={full || undefined}
          // Beside the list, the open one spans every row and one more that takes its extra height.
          style={{
            gridTemplateRows: `repeat(${String(rows.length)}, auto) 1fr`,
          }}
        >
          {rows.map(({ intent, item }) => {
            if (item !== undefined)
              return (
                <li
                  key={intent.id}
                  className="min-w-0 @3xl:in-data-full:col-start-1"
                >
                  <RowWithAgain
                    row={<DecidedRow item={item} latest={item === latest} />}
                  >
                    {lapsedAgain(item.decision)}
                  </RowWithAgain>
                </li>
              )
            const open = intent === selected
            const words = rowWords(intent, now, todos, read, open)
            return (
              <li
                key={intent.id}
                className="min-w-0 @3xl:in-data-full:contents"
              >
                <div className="min-w-0 @3xl:in-data-full:col-start-1">
                  <WaitingRow
                    intent={intent}
                    title={words.title}
                    detail={words.detail}
                    open={open}
                    staysOpen={full}
                    onToggle={() => {
                      setPicked(intent.id)
                      if (!open) setSelectedId(intent.id)
                      else if (!full) setSelectedId(null)
                    }}
                  />
                </div>
                {open ? (
                  <div className="min-w-0 pt-1 pb-4 @3xl:in-data-full:col-start-2 @3xl:in-data-full:row-start-1 @3xl:in-data-full:-row-end-1 @3xl:in-data-full:border-l @3xl:in-data-full:pl-6">
                    <ApprovalCard
                      intent={intent}
                      now={now}
                      asked={words.asked}
                      todos={todos}
                      size={size}
                      cameUp={
                        gone ||
                        named !== undefined ||
                        (!stillFirst && intent.id !== picked)
                      }
                      passkeyEnrolled={passkeyEnrolled !== false}
                      isKey={isKey}
                      onTitle={(title) =>
                        setRead((current) =>
                          new Map(current).set(intent.id, title)
                        )
                      }
                      onDecided={(decision) => decide(intent, decision)}
                      onReplaced={replaced}
                      onSkip={count > 1 ? () => skip(intent.id) : undefined}
                      onHeld={setDeciding}
                    />
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
      {full && !batching && total > count ? (
        <p className="text-sm text-muted-foreground">
          These are the newest {count} of {total}.
        </p>
      ) : null}
      {state.status === "ready" && count === 0 && !batching ? (
        <div
          ref={clearMessage}
          tabIndex={-1}
          className="flex items-center gap-3 outline-none"
        >
          <p role="status" className="sr-only">
            Nothing is waiting
          </p>
          {/* After a decision its own row says how it ended. */}
          {rows.length === 0 ? <RestMark /> : null}
          <Button
            variant="ghost"
            className="-ml-3 min-h-11 text-muted-foreground"
            onClick={() => openThing("done")}
          >
            What eido did
          </Button>
        </div>
      ) : null}
      {!batching && (hidden > 0 || canBatch) ? (
        <div className="flex flex-wrap gap-2">
          {canBatch ? (
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => {
                setNotice(null)
                setDecided([])
                setBatching(true)
              }}
            >
              Approve several
            </Button>
          ) : null}
          {hidden > 0 ? (
            <Button
              variant="ghost"
              className="min-h-11 text-muted-foreground"
              onClick={() =>
                openThing(
                  "waiting",
                  selected === undefined ? {} : { intent: selected.id },
                  { full: true }
                )
              }
            >
              {hidden} more
            </Button>
          ) : null}
        </div>
      ) : null}
      {lapsed.length > 0 && !batching ? (
        <LapsedFold
          items={lapsed}
          namedId={named?.id}
          now={now}
          open={lapsedOpen ?? named !== undefined}
          onOpenChange={setLapsedOpen}
          againFor={againFor}
        />
      ) : null}
    </div>
  )
}
