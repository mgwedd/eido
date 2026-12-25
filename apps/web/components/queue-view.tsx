"use client"

import Link from "next/link"
import * as React from "react"
import {
  CircleAlert,
  CircleCheck,
  CircleSlash,
  FileText,
  History,
  Pencil,
} from "lucide-react"

import type {
  EmailRepliesChoice,
  GateDecisionResult,
  GateIntentHistory,
  GatePrepareApproval,
} from "@eido/schemas"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { Input } from "@eido/ui/components/input"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemFooter,
  ItemHeader,
  ItemTitle,
} from "@eido/ui/components/item"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@eido/ui/components/sheet"
import { Skeleton } from "@eido/ui/components/skeleton"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@eido/ui/components/trace"
import {
  ModelNote,
  PayloadFields,
  PayloadHash,
} from "@/components/approval-parts"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { UndoAfterTap } from "@/components/confirm/undo-after-tap"
import { OutcomeLine, RunningLine } from "@/components/trace-lines"
import { QueueCardSkeleton } from "@/components/skeletons"
import { ExecOutcomeBanner } from "@/components/exec-outcome-banner"
import { QueueBatch } from "@/components/queue-batch"
import { useRefreshQueueCount } from "@/components/queue-count"
import { QueueContextUsed } from "@/components/queue-context-used"
import { QueueEditSheet } from "@/components/queue-edit-sheet"
import { RepliesChoice } from "@/components/replies-choice"
import { InjectionFlag } from "@/components/injection-flag"
import { MailSignals } from "@/components/mail-signals"
import { useReachability } from "@/components/reachability"
import { ShortcutKeys } from "@/components/shortcuts-provider"
import { useKeydown } from "@/hooks/use-keydown"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useThingsTodos } from "@/hooks/use-things-todos"
import {
  prepareApproval,
  signApproval,
  strengthOf,
  strengthOnceEdited,
  tapApproval,
  tapEffect,
} from "@/lib/approval/sign"
import { CLOSED_TEXT, ruleOf } from "@/lib/access/stop"
import { expiredUnlockUrl, loadCredentialStatus } from "@/lib/auth/unlock"
import { enrolUrl } from "@/lib/enrol"
import { queueBanner } from "@/lib/exec-outcome"
import {
  confirmFieldIntent,
  editIntent,
  loadHistory,
  loadQueue,
  rejectIntent,
} from "@/lib/queue/api"
import { canBatch as enoughToBatch } from "@/lib/queue/batch"
import {
  REJECT_REASONS,
  buildCard,
  historyRows,
  mailMessageSha256,
  parseConfirmField,
  SWIPE_START_PX,
  swipeOutcome,
  swipeStyle,
  waitingSince,
  type ConfirmFieldCardData,
} from "@/lib/queue/card"
import {
  buildEditedIntent,
  type EditRefusal,
  editRefusal,
  editableFields,
  hasEditForm,
} from "@/lib/queue/edit"
import { changedReplies, repliesIn } from "@/lib/queue/email-replies"
import { NO_TODOS, settledNote, type ThingsTodos } from "@/lib/queue/todos"
import { isInteractiveTarget, isShortcutEvent } from "@/lib/shortcuts"
import { formatWaiting } from "@/lib/relative-time"
import { describeKind, pendingLabel, type PendingIntent } from "@/lib/today"
import { authenticatorCopy, useAuthenticatorLabel } from "@/lib/authenticator"

/** The session ended: sign in again and come back to this page. */
function goToUnlock() {
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )
}

type ListState =
  | { status: "loading" }
  | { status: "unreachable" }
  | {
      status: "ready"
      intents: PendingIntent[]
      /** How many wait in all, when that is more than are listed. */
      total?: number
    }

type CardState =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "mismatch" }
  | { status: "ready"; prepared: GatePrepareApproval }

type HistoryState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; history: GateIntentHistory }

type Action =
  | { status: "idle" }
  | { status: "signing" }
  | { status: "cancelled" }
  | { status: "error"; message: string }

const localTime = (iso: string) =>
  new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(iso))

function formatFieldValue(
  typed: ConfirmFieldCardData["value"]["typed"],
  raw: string
): string {
  if (typed === undefined || typed === null) return raw
  if (typeof typed === "string") return typed
  if (typeof typed === "number") return String(typed)
  if (
    typeof typed === "object" &&
    "amount_minor" in typed &&
    "currency" in typed
  ) {
    const amount = (typed.amount_minor / 100).toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
    return `${typed.currency} ${amount}`
  }
  return raw
}

function formatFieldLabel(field: string): string {
  switch (field) {
    case "action":
      return "Action"
    case "party":
      return "Party"
    case "amount":
      return "Amount"
    case "due_date":
      return "Due date"
    case "reference_number":
      return "Reference number"
    default:
      return field.replace(/_/g, " ")
  }
}

/** The waiting list. A decision that starts (`held`) drops a read on its way, which predates it. */
function useQueue(held: boolean) {
  const [state, setState] = React.useState<ListState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  /** When the list on screen was read: waits are counted to it, and the offline notice names it. */
  const [loadedAt, setLoadedAt] = React.useState(() => new Date())
  const reading = React.useRef<AbortController>(null)
  React.useEffect(() => {
    const controller = new AbortController()
    reading.current = controller
    void loadQueue(controller.signal).then((result) => {
      if (controller.signal.aborted) return
      if (!result.ok && result.status === 401) return goToUnlock()
      if (result.ok) setLoadedAt(new Date())
      setState(
        keepShown<ListState>(
          result.ok
            ? {
                status: "ready",
                intents: result.value,
                ...(result.total === undefined ? {} : { total: result.total }),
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
    if (held) reading.current?.abort()
  }, [held])
  return {
    state,
    loadedAt,
    reload,
    /** Reads again behind the cards on screen, which stay if the read fails. */
    refresh: () => setAttempt((n) => n + 1),
    remove: (id: string) =>
      setState((current) =>
        current.status === "ready"
          ? {
              ...current,
              intents: current.intents.filter((intent) => intent.id !== id),
            }
          : current
      ),
  }
}

function HistoryList({
  state,
  editedFrom,
  onRetry,
}: {
  state: HistoryState
  /** The id of the intent this one replaced, when it was created by an edit. */
  editedFrom?: string
  onRetry: () => void
}) {
  if (state.status === "loading")
    return <RunningLine label="Loading history…" />
  if (state.status === "error")
    return (
      <div className="flex flex-col items-start gap-2">
        <OutcomeLine role="alert">
          Could not load history from the audit log.
        </OutcomeLine>
        <Button variant="outline" className="min-h-11" onClick={onRetry}>
          Retry
        </Button>
      </div>
    )
  const rows = historyRows(state.history, localTime, editedFrom)
  if (rows.length === 0)
    return <p className="text-sm text-muted-foreground">No history recorded</p>
  return (
    <ol className="flex flex-col gap-2 text-sm text-foreground">
      {rows.map((row) => (
        <li key={row.key} className="flex flex-col">
          <span>
            <time dateTime={row.iso} title={row.iso}>
              {row.time}
            </time>
            {" · "}
            {row.change}
            {" · "}
            {row.actor}
          </span>
          {row.reason ? (
            <span className="text-muted-foreground">{row.reason}</span>
          ) : null}
        </li>
      ))}
    </ol>
  )
}

function RejectSheet({
  open,
  busy,
  onChoose,
  onOpenChange,
}: {
  open: boolean
  busy: boolean
  onChoose: (code: (typeof REJECT_REASONS)[number]["code"] | undefined) => void
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom">
        <SheetHeader>
          <SheetTitle>Reject</SheetTitle>
          <SheetDescription>Why? You can skip this.</SheetDescription>
        </SheetHeader>
        <div className="flex flex-wrap gap-2 px-4">
          {REJECT_REASONS.map((reason) => (
            <Button
              key={reason.code}
              variant="outline"
              className="min-h-11"
              disabled={busy}
              onClick={() => onChoose(reason.code)}
            >
              {reason.label}
            </Button>
          ))}
        </div>
        <SheetFooter>
          <Button
            variant="ghost"
            className="min-h-11"
            disabled={busy}
            onClick={() => onChoose(undefined)}
          >
            Reject without a reason
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}

const MAIN_ACTION = "min-h-11 max-md:min-h-[60px] max-md:min-w-32 max-md:flex-1"

/** Wraps on a phone so no button is cut off; stays above the fixed tab bar while the card scrolls. */
const ACTION_BAR =
  "flex-wrap gap-3 max-md:flex-row-reverse max-md:justify-center max-md:sticky max-md:bottom-[calc(53px+env(safe-area-inset-bottom))] max-md:z-10 max-md:rounded-2xl max-md:bg-card max-md:py-2 max-md:[&_[data-slot=kbd-group]]:hidden"

/** Approves a prepared step the way its strength asks for. */
const confirm = (prepared: GatePrepareApproval) =>
  strengthOf(prepared) === "tap"
    ? tapApproval(prepared)
    : signApproval(prepared)

/** One approval, as a confirmation: the payload as labelled fields, the model's note apart, then the actions. */
function ApprovalCard({
  intent,
  now,
  onDecided,
  onReplaced,
  onSkip,
  onHeld,
  passkeyEnrolled = true,
  todos = NO_TODOS,
}: {
  intent: PendingIntent
  now: Date
  /** What Things calls the to-dos proposals name by id; shown beside the payload, never in it. */
  todos?: ThingsTodos
  /** False only when the gate says this device has no passkey; unknown counts as enrolled. */
  passkeyEnrolled?: boolean
  onDecided: (
    message: string,
    execution?: GateDecisionResult["execution"],
    /** The intent a tap just ran, whose undo is worth offering here. */
    tapped?: string,
    /** The rule that decided it, when it was not the owner here. */
    rule?: { href: string; label: string }
  ) => void
  /** The edit replaced this intent with a new pending one that was not approved. */
  onReplaced?: (newIntentId: string, message: string) => void
  /** Leaves this one waiting and shows the next. Absent when nothing else waits. */
  onSkip?: () => void
  /** True while the owner is signing, editing or choosing a reason, so nothing may move under them. */
  onHeld?: (held: boolean) => void
}) {
  const copy = authenticatorCopy(useAuthenticatorLabel())
  const [card, setCard] = React.useState<CardState>({ status: "loading" })
  const [history, setHistory] = React.useState<HistoryState>({
    status: "loading",
  })
  const [action, setAction] = React.useState<Action>({ status: "idle" })
  const [rejectOpen, setRejectOpen] = React.useState(false)
  const [editOpen, setEditOpen] = React.useState(false)
  const [editError, setEditError] = React.useState<EditRefusal | null>(null)
  const [reloads, setReloads] = React.useState(0)
  const [historyReloads, setHistoryReloads] = React.useState(0)
  const [dx, setDx] = React.useState(0)
  const dragStart = React.useRef<number | null>(null)
  const [dragging, setDragging] = React.useState(false)
  const reducedMotion = useReducedMotion()
  const heading = React.useRef<HTMLHeadingElement>(null)

  const isConfirm = intent.kind === "confirm.field"
  const payloadText =
    card.status === "ready" ? card.prepared.payload : undefined
  const confirmData = React.useMemo(
    () =>
      isConfirm && payloadText ? parseConfirmField(payloadText) : undefined,
    [isConfirm, payloadText]
  )

  /** What the owner set for the replies on this card, before they approve it. */
  const [picked, setPicked] = React.useState<EmailRepliesChoice>()
  const proposed = React.useMemo(
    () => (payloadText === undefined ? undefined : repliesIn(payloadText)),
    [payloadText]
  )
  const replies = changedReplies(proposed, picked)

  const [isEditing, setIsEditing] = React.useState(false)
  const [customEditValue, setCustomEditValue] = React.useState<string | null>(
    null
  )
  const editValue =
    customEditValue ??
    (confirmData
      ? formatFieldValue(confirmData.value.typed, confirmData.value.raw)
      : "")

  React.useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      const result = await prepareApproval(intent.id, controller.signal)
      if (controller.signal.aborted) return
      if (!result.ok && result.error.code === "unauthenticated")
        return goToUnlock()
      if (!result.ok)
        return setCard({
          status:
            result.error.code === "payload_changed" ? "mismatch" : "failed",
        })
      setCard({ status: "ready", prepared: result.value })
    })()
    return () => controller.abort()
  }, [intent.id, reloads])

  React.useEffect(() => {
    const controller = new AbortController()
    void loadHistory(intent.id, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      if (!result.ok && result.status === 401) return goToUnlock()
      setHistory(
        result.ok
          ? { status: "ready", history: result.value }
          : { status: "error" }
      )
    })
    return () => controller.abort()
  }, [intent.id, historyReloads])

  const view =
    card.status === "ready" && !isConfirm
      ? buildCard(card.prepared.kind, card.prepared.payload, now, card.prepared)
      : undefined
  const todo = view?.todoId === undefined ? undefined : todos.get(view.todoId)
  const settled = settledNote(todo)
  // Nothing is left to complete, cancel or schedule. A finished to-do can still be edited, unless
  // Things no longer has it.
  const rejectFirst =
    settled !== undefined &&
    (intent.kind !== "things.update_todo" || todo?.status === "gone")
  const messageSha256 =
    card.status === "ready"
      ? mailMessageSha256(card.prepared.kind, card.prepared.payload)
      : undefined
  const waiting = formatWaiting(
    waitingSince(
      history.status === "ready" ? history.history : undefined,
      intent.createdAt
    ),
    now
  )
  const busy = action.status === "signing"
  const held =
    busy || editOpen || rejectOpen || isEditing || replies !== undefined
  React.useEffect(() => {
    if (!held) return
    onHeld?.(true)
    return () => onHeld?.(false)
  }, [held, onHeld])
  const offline = useReachability() === "unreachable"
  const strength = strengthOf(card.status === "ready" ? card.prepared : intent)
  const canApprove =
    card.status === "ready" &&
    view !== undefined &&
    !busy &&
    !offline &&
    (strength === "tap" || passkeyEnrolled)
  const canReject = !busy && !offline
  const canConfirm =
    card.status === "ready" && confirmData !== undefined && !busy

  const approve = async () => {
    if (card.status !== "ready") return
    // What they set is a part of the email, so it is saved first and then signed with it.
    if (replies !== undefined) return submitEdit({})
    const tapped = strength === "tap" ? intent.id : undefined
    setAction({ status: "signing" })
    const result = await confirm(card.prepared)
    if (result.ok) return onDecided("Approved", result.value.execution, tapped)
    if (result.error.code === "unauthenticated") return goToUnlock()
    if (result.error.code === "already_decided")
      return onDecided("Already decided")
    // The gate's one meaning of this here: the rules changed since it was asked, and it is over.
    if (result.error.code === "forbidden")
      return onDecided(CLOSED_TEXT, undefined, undefined, ruleOf(card.prepared))
    if (result.error.code === "payload_changed") {
      setAction({ status: "idle" })
      return setCard({ status: "mismatch" })
    }
    if (result.error.code === "cancelled")
      return setAction({ status: "cancelled" })
    // What the gate wants for it now is in a fresh read of it.
    if (result.error.code === "verification_failed" && strength === "tap")
      setReloads((n) => n + 1)
    setAction({
      status: "error",
      message:
        result.error.code !== "verification_failed"
          ? result.error.message
          : strength === "tap"
            ? "This one needs your passkey. Nothing was done yet."
            : "Your passkey wasn’t accepted. Nothing was done.",
    })
  }

  const canEdit =
    card.status === "ready" &&
    view !== undefined &&
    !busy &&
    !offline &&
    // Without a passkey, an edit that needs one would leave a change nobody here can approve.
    (passkeyEnrolled || strengthOnceEdited(card.prepared) === "tap") &&
    editableFields(card.prepared.payload).length > 0

  const submitEdit = async (values: Record<string, string>) => {
    if (card.status !== "ready") return
    const edited = buildEditedIntent(card.prepared.payload, values, replies)
    if (edited === undefined) return
    setEditError(null)
    setAction({ status: "signing" })
    const result = await editIntent(intent.id, edited)
    if (!result.ok) {
      if (result.error.code === "unauthenticated") return goToUnlock()
      setAction({ status: "idle" })
      if (
        result.error.code === "already_decided" ||
        result.error.code === "not_found"
      ) {
        setEditOpen(false)
        return onDecided("Already decided")
      }
      const refusal = editRefusal(result.error)
      // Set on the card and not in the form: the card says why.
      if (!editOpen)
        return setAction({
          status: "error",
          message: [refusal.message, refusal.detail]
            .filter((part) => part !== undefined)
            .join(" "),
        })
      return setEditError(refusal)
    }
    const signed = await confirm(result.value)
    if (!signed.ok && signed.error.code === "unauthenticated")
      return goToUnlock()
    setEditOpen(false)
    if (signed.ok)
      return onDecided(
        "Approved",
        signed.value.execution,
        strengthOf(result.value) === "tap" ? result.value.intentId : undefined
      )
    // The gate has already replaced this intent with the edited one, so the queue reloads onto it.
    onReplaced?.(
      result.value.intentId,
      signed.error.code === "cancelled"
        ? `Edit saved. ${copy.subject} did not complete, so the edited change still waits.`
        : signed.error.message
    )
  }

  const handleConfirm = async (customValue?: unknown) => {
    if (!confirmData) return
    setAction({ status: "signing" })
    const result = await confirmFieldIntent(
      intent.id,
      confirmData.extractionId,
      confirmData.field,
      customValue
    )
    if (result.ok) {
      return onDecided("Confirmed")
    }
    setAction({ status: "error", message: result.message })
  }

  useKeydown((event) => {
    if (!isShortcutEvent(event) || event.repeat) return
    if (event.key === "s") {
      if (busy || !onSkip) return
      event.preventDefault()
      onSkip()
    } else if (isConfirm) {
      if (
        (event.key === "c" || event.key === "a") &&
        canConfirm &&
        !isEditing
      ) {
        event.preventDefault()
        void handleConfirm(isEditing ? editValue : undefined)
      } else if (event.key === "e" && !busy) {
        event.preventDefault()
        setIsEditing((prev) => !prev)
      } else if (event.key === "Enter" && !isInteractiveTarget(event.target)) {
        event.preventDefault()
        heading.current?.focus()
      }
    } else {
      if (event.key === "a" && canApprove) {
        event.preventDefault()
        void approve()
      } else if (event.key === "e" && canEdit) {
        event.preventDefault()
        setEditError(null)
        setEditOpen(true)
      } else if (event.key === "r" && canReject) {
        event.preventDefault()
        setRejectOpen(true)
      } else if (event.key === "Enter" && !isInteractiveTarget(event.target)) {
        event.preventDefault()
        heading.current?.focus()
      }
    }
  })

  const reject = async (code?: (typeof REJECT_REASONS)[number]["code"]) => {
    setAction({ status: "signing" })
    const result = await rejectIntent(intent.id, code)
    if (!result.ok && result.error.code === "unauthenticated")
      return goToUnlock()
    setRejectOpen(false)
    if (result.ok)
      return onDecided(code ? "Rejected · reason saved for evals" : "Rejected")
    if (result.error.code === "already_decided")
      return onDecided("Already decided")
    setAction({ status: "error", message: result.error.message })
  }

  const finishSwipe = () => {
    const outcome = swipeOutcome(dx)
    dragStart.current = null
    setDragging(false)
    setDx(0)
    if (isConfirm) {
      if (outcome === "approve" && canConfirm)
        void handleConfirm(isEditing ? editValue : undefined)
      if (outcome === "reject") onSkip?.()
    } else {
      if (outcome === "approve" && canApprove) void approve()
      if (outcome === "reject" && canReject) setRejectOpen(true)
    }
  }

  const label =
    dx >= 40
      ? isConfirm
        ? "Confirm"
        : "Approve"
      : dx <= -40
        ? isConfirm
          ? onSkip && "Skip"
          : "Reject"
        : null

  const documentUrl = confirmData
    ? `/documents/${confirmData.source.docSha256}?start=${confirmData.source.start}&end=${confirmData.source.end}${
        confirmData.source.page !== undefined
          ? `&page=${confirmData.source.page}`
          : ""
      }${
        confirmData.source.line !== undefined
          ? `&line=${confirmData.source.line}`
          : ""
      }&from=${encodeURIComponent(`/queue?intent=${intent.id}`)}`
    : undefined

  const rejectButton = (
    <Button
      variant={rejectFirst ? "default" : "destructive"}
      size="lg"
      className={rejectFirst ? MAIN_ACTION : "min-h-11"}
      disabled={!canReject}
      aria-keyshortcuts="r"
      onClick={() => setRejectOpen(true)}
    >
      Reject
      <ShortcutKeys keys={["r"]} />
    </Button>
  )

  const skipButton = onSkip ? (
    <Button
      variant="outline"
      size="lg"
      className="min-h-11"
      disabled={busy}
      aria-keyshortcuts="s"
      onClick={onSkip}
    >
      Skip
      <ShortcutKeys keys={["s"]} />
    </Button>
  ) : null

  return (
    <article
      aria-labelledby={`card-${intent.id}`}
      className="flex touch-pan-y flex-col gap-4"
      style={swipeStyle(dx, dragging, reducedMotion)}
      onPointerDown={(event) => {
        dragStart.current = event.clientX
      }}
      onPointerMove={(event) => {
        if (dragStart.current === null) return
        // Released outside the card before it became a swipe, so no pointerup arrived here.
        if (event.buttons === 0) {
          dragStart.current = null
          return
        }
        const moved = event.clientX - dragStart.current
        if (!dragging) {
          if (Math.abs(moved) < SWIPE_START_PX) return
          // Only a swipe takes the pointer: a captured press never clicks the button under it.
          event.currentTarget.setPointerCapture(event.pointerId)
          setDragging(true)
        }
        setDx(moved)
      }}
      onPointerUp={finishSwipe}
      onPointerCancel={() => {
        dragStart.current = null
        setDragging(false)
        setDx(0)
      }}
    >
      <Item
        variant="outline"
        className="flex-col flex-nowrap items-stretch gap-4 bg-card"
      >
        <ItemHeader className="items-start gap-3">
          <p className="text-sm text-muted-foreground">
            {describeKind(intent.kind)}
          </p>
          {isConfirm ? (
            <Badge
              variant="outline"
              className="border-confirm-border bg-confirm text-confirm-foreground"
            >
              Confirm
            </Badge>
          ) : (
            <Badge variant="outline">Approval</Badge>
          )}
        </ItemHeader>
        {label ? (
          <p className="text-sm font-semibold" aria-hidden="true">
            {label}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <h2
            id={`card-${intent.id}`}
            ref={heading}
            tabIndex={-1}
            className="min-w-0 text-lg font-semibold break-words outline-none"
          >
            {confirmData
              ? `Confirm ${confirmData.documentTitle ? `${confirmData.documentTitle} ` : ""}${formatFieldLabel(confirmData.field)}`
              : (view?.title ?? describeKind(intent.kind))}
          </h2>
          <InjectionFlag
            injection={
              (card.status === "ready" ? card.prepared.injection : undefined) ??
              intent.injection
            }
          />
        </div>
        {messageSha256 ? (
          <MailSignals
            key={messageSha256}
            sha256={messageSha256}
            defaultExpanded
          />
        ) : null}
        {card.status === "loading" ? (
          <>
            <p role="status" className="sr-only">
              Loading the change…
            </p>
            <Skeleton className="h-20 w-full" />
          </>
        ) : null}
        {card.status === "failed" ||
        (card.status === "ready" && !view && !confirmData) ? (
          <div className="flex flex-col items-start gap-2">
            <OutcomeLine role="alert">Could not load this change.</OutcomeLine>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => setReloads((n) => n + 1)}
            >
              Retry
            </Button>
          </div>
        ) : null}
        {card.status === "mismatch" ? (
          <div className="flex flex-col items-start gap-2">
            <OutcomeLine role="alert">
              This does not match what Eido stored. Nothing was done.
            </OutcomeLine>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => setReloads((n) => n + 1)}
            >
              Reload
            </Button>
          </div>
        ) : null}

        {confirmData ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
                {formatFieldLabel(confirmData.field)}
              </span>
              <div className="flex flex-wrap items-baseline gap-3">
                <span className="text-3xl font-bold tracking-tight">
                  {formatFieldValue(
                    confirmData.value.typed,
                    confirmData.value.raw
                  )}
                </span>
                {confirmData.value.raw &&
                confirmData.value.raw !==
                  formatFieldValue(
                    confirmData.value.typed,
                    confirmData.value.raw
                  ) ? (
                  <span className="font-mono text-sm text-muted-foreground">
                    (written &ldquo;{confirmData.value.raw}&rdquo;)
                  </span>
                ) : null}
              </div>
            </div>

            {isEditing ? (
              <div className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-3">
                <label
                  htmlFor={`edit-field-${intent.id}`}
                  className="text-xs font-medium text-muted-foreground"
                >
                  Edit {formatFieldLabel(confirmData.field)}
                </label>
                <Input
                  id={`edit-field-${intent.id}`}
                  type="text"
                  value={editValue}
                  onChange={(e) => setCustomEditValue(e.target.value)}
                  onInput={(e) =>
                    setCustomEditValue((e.target as HTMLInputElement).value)
                  }
                  placeholder="Enter new value"
                  disabled={busy}
                />
              </div>
            ) : null}

            {documentUrl ? (
              <TraceLine>
                <TraceIcon>
                  <FileText />
                </TraceIcon>
                <Link
                  href={documentUrl}
                  className="text-primary underline underline-offset-4 hover:text-primary/80"
                >
                  Source: {confirmData.documentTitle ?? "Document"}
                  {confirmData.source.page !== undefined
                    ? ` · Page ${confirmData.source.page}`
                    : ""}
                  {confirmData.source.line !== undefined
                    ? ` · Line ${confirmData.source.line}`
                    : ""}
                </Link>
              </TraceLine>
            ) : null}

            <p className="text-sm text-muted-foreground">
              Eido is {Math.round(confirmData.confidence * 100)}% sure it read
              this right. It asks when it is less than{" "}
              {Math.round(confirmData.threshold * 100)}% sure.
            </p>

            {confirmData.contextSources &&
            confirmData.contextSources.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                Context sources: {confirmData.contextSources.join(", ")}
              </p>
            ) : card.status === "ready" ? (
              <QueueContextUsed documentIds={card.prepared.documentIds} />
            ) : null}
          </div>
        ) : view ? (
          <>
            {settled ? (
              <OutcomeLine role="status" icon={<CircleCheck />}>
                {rejectFirst
                  ? `${settled}. Reject clears this card and changes nothing.`
                  : settled}
              </OutcomeLine>
            ) : null}
            <PayloadFields
              fields={view.fields.filter((field) => field.replies !== true)}
              todos={todos}
            />
            {card.status === "ready" && proposed !== undefined ? (
              <RepliesChoice
                party={card.prepared.party}
                value={picked ?? proposed}
                changed={replies !== undefined}
                most={card.prepared.repliesMost}
                disabled={!canApprove}
                onChange={setPicked}
              />
            ) : null}
          </>
        ) : null}

        {card.status === "ready" && !confirmData ? (
          <QueueContextUsed documentIds={card.prepared.documentIds} />
        ) : null}
        {card.status === "ready" && card.prepared.rationale ? (
          <ModelNote
            id={`note-${intent.id}`}
            note={card.prepared.rationale}
            from={card.prepared.rationaleFrom}
          />
        ) : null}
        <ItemFooter className="flex-wrap text-xs text-muted-foreground">
          <span>{waiting}</span>
          {/* What they set is not in it yet: the changed email gets a hash of its own. */}
          {card.status === "ready" && replies === undefined ? (
            <PayloadHash hash={card.prepared.payloadHash} />
          ) : null}
        </ItemFooter>
        <section aria-label="History">
          <Trace>
            <TraceCollapsible defaultOpen>
              <h3>
                <TraceCollapsibleTrigger className="min-h-11 md:pointer-fine:min-h-0">
                  <TraceLine>
                    <TraceIcon>
                      <History />
                    </TraceIcon>
                    <TraceTitle>History</TraceTitle>
                  </TraceLine>
                </TraceCollapsibleTrigger>
              </h3>
              <TraceCollapsibleContent>
                <HistoryList
                  state={history}
                  editedFrom={intent.editedFrom}
                  onRetry={() => {
                    setHistory({ status: "loading" })
                    setHistoryReloads((n) => n + 1)
                  }}
                />
              </TraceCollapsibleContent>
            </TraceCollapsible>
          </Trace>
        </section>
        {action.status === "signing" ? (
          <RunningLine
            label={
              isConfirm
                ? "Confirming…"
                : strength === "tap"
                  ? "Working…"
                  : "Waiting for your passkey"
            }
          />
        ) : null}
        {action.status === "cancelled" ? (
          <OutcomeLine role="status" icon={<CircleSlash />}>
            Cancelled. Nothing was done.
          </OutcomeLine>
        ) : null}
        {action.status === "error" ? (
          <OutcomeLine role="alert">{action.message}</OutcomeLine>
        ) : null}
        {!isConfirm && canApprove && strength === "tap" ? (
          <p id={`effect-${intent.id}`} className="text-sm">
            {tapEffect([intent.kind])}
          </p>
        ) : null}
        <p className="text-center text-xs text-muted-foreground md:hidden">
          {isConfirm
            ? `Swipe right to confirm${onSkip ? " · left to skip" : ""}`
            : "Swipe right to approve · left to reject"}
        </p>
        {isConfirm ? (
          <ItemActions className={ACTION_BAR}>
            <Button
              size="lg"
              className="min-h-11 bg-confirm-foreground text-confirm hover:bg-confirm-foreground/90 max-md:min-h-[60px] max-md:min-w-32 max-md:flex-1"
              disabled={!canConfirm}
              aria-keyshortcuts="c"
              onClick={() =>
                void handleConfirm(isEditing ? editValue : undefined)
              }
            >
              Confirm
              <ShortcutKeys keys={["c"]} />
            </Button>
            <Button
              variant="outline"
              size="lg"
              className="min-h-11"
              disabled={busy}
              aria-keyshortcuts="e"
              onClick={() => setIsEditing((prev) => !prev)}
            >
              {isEditing ? "Cancel edit" : "Edit value"}
              <ShortcutKeys keys={["e"]} />
            </Button>
            {skipButton}
          </ItemActions>
        ) : (
          <ItemActions className={ACTION_BAR}>
            {rejectFirst ? rejectButton : null}
            {passkeyEnrolled || strength === "tap" ? (
              <ConfirmButton
                strength={strength}
                action="Approve"
                variant={rejectFirst ? "outline" : "default"}
                size="lg"
                className={rejectFirst ? "min-h-11" : MAIN_ACTION}
                disabled={!canApprove}
                aria-describedby={
                  strength === "tap" ? `effect-${intent.id}` : undefined
                }
                aria-keyshortcuts="a"
                onConfirm={approve}
              >
                <ShortcutKeys keys={["a"]} />
              </ConfirmButton>
            ) : (
              <Link
                href={enrolUrl("/queue")}
                className={`${buttonVariants({ size: "lg" })} ${MAIN_ACTION}`}
              >
                Enroll this device
              </Link>
            )}
            {hasEditForm(intent.kind) ? (
              <Button
                variant="outline"
                size="lg"
                className="min-h-11"
                disabled={!canEdit}
                aria-label="Edit and approve"
                aria-expanded={editOpen}
                aria-keyshortcuts="e"
                onClick={() => {
                  setEditError(null)
                  setEditOpen(true)
                }}
              >
                <Pencil aria-hidden />
                <span>
                  Edit<span className="hidden md:inline"> and approve</span>
                </span>
                <ShortcutKeys keys={["e"]} />
              </Button>
            ) : null}
            {rejectFirst ? null : rejectButton}
            {skipButton}
          </ItemActions>
        )}
        {offline && !isConfirm ? (
          <p className="text-center text-xs text-muted-foreground">
            Approvals need a connection.
          </p>
        ) : null}
      </Item>
      {card.status === "ready" ? (
        <QueueEditSheet
          open={editOpen}
          intentId={intent.id}
          kind={intent.kind}
          payload={card.prepared.payload}
          strength={strengthOnceEdited(card.prepared)}
          busy={busy}
          refusal={editError}
          onSubmit={(values) => void submitEdit(values)}
          onOpenChange={setEditOpen}
        />
      ) : null}
      <RejectSheet
        open={rejectOpen}
        busy={busy}
        onChoose={(code) => void reject(code)}
        onOpenChange={setRejectOpen}
      />
    </article>
  )
}

function QueueRow({
  intent,
  now,
  todos,
  selected,
  onSelect,
}: {
  intent: PendingIntent
  now: Date
  todos: ThingsTodos
  selected: boolean
  onSelect: () => void
}) {
  const isConfirm = intent.kind === "confirm.field"
  const { title, detail } = pendingLabel(intent, now, todos)
  return (
    <li>
      <Item
        variant="outline"
        size="sm"
        className="min-h-11 items-start gap-2 text-left hover:bg-muted aria-[current=true]:bg-muted"
        render={
          <button
            type="button"
            data-queue-row={intent.id}
            aria-current={selected ? "true" : undefined}
            onClick={onSelect}
          />
        }
      >
        <ItemContent className="min-w-0">
          <ItemTitle className="line-clamp-none break-words">{title}</ItemTitle>
          <span className="text-xs text-muted-foreground">{detail}</span>
        </ItemContent>
        {isConfirm ? (
          <Badge
            variant="outline"
            className="border-confirm-border bg-confirm text-confirm-foreground"
          >
            Confirm
          </Badge>
        ) : null}
      </Item>
      {intent.injection || intent.messageSha256 ? (
        <div className="flex flex-col gap-2 px-3 pb-3">
          <InjectionFlag injection={intent.injection} />
          {intent.messageSha256 ? (
            <MailSignals
              key={intent.messageSha256}
              sha256={intent.messageSha256}
            />
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

const clockTime = (date: Date) =>
  `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`

/** Whether the gate has a passkey for this device; undefined until it answers, and when it cannot. */
function usePasskeyEnrolled(): boolean | undefined {
  const [enrolled, setEnrolled] = React.useState<boolean>()
  React.useEffect(() => {
    const controller = new AbortController()
    void loadCredentialStatus(controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setEnrolled(result.ok ? result.status.enrolled : undefined)
    })
    return () => controller.abort()
  }, [])
  return enrolled
}

const NONE: readonly PendingIntent[] = []

function QueueView({ initialId }: { initialId?: string }) {
  const [deciding, setDeciding] = React.useState(false)
  const [batching, setBatching] = React.useState(false)
  const held = deciding || batching
  const { state, loadedAt: now, reload, refresh, remove } = useQueue(held)
  const refreshCount = useRefreshQueueCount()
  const passkeyEnrolled = usePasskeyEnrolled()
  const offline = useReachability() === "unreachable"
  const [selectedId, setSelectedId] = React.useState(initialId)
  const [message, setMessage] = React.useState<{
    text: string
    /** The proposal was decided. An edit whose signature did not complete is still waiting. */
    settled: boolean
    link?: { href: string; label: string }
  } | null>(null)
  const [undoable, setUndoable] = React.useState<string>()
  const [notRun, setNotRun] =
    React.useState<ReturnType<typeof queueBanner>>(null)

  const intents = state.status === "ready" ? state.intents : NONE
  const todos = useThingsTodos(intents, held)
  // The card a link named, or the one open when they left, is no longer waiting: say so before
  // another card stands in its place.
  const gone =
    selectedId !== undefined &&
    intents.length > 0 &&
    !intents.some((intent) => intent.id === selectedId)
  const selected =
    intents.find((intent) => intent.id === selectedId) ?? intents[0]
  const position = selected ? intents.indexOf(selected) + 1 : 0
  useRefreshOnReturn(
    () => {
      setSelectedId(selected?.id)
      refresh()
    },
    { paused: held }
  )

  useKeydown((event) => {
    if (batching || !isShortcutEvent(event) || intents.length === 0) return
    const step = event.key === "j" ? 1 : event.key === "k" ? -1 : 0
    if (step !== 0) {
      event.preventDefault()
      const next = Math.min(
        intents.length - 1,
        Math.max(0, (selected ? intents.indexOf(selected) : 0) + step)
      )
      setSelectedId(intents[next]?.id)
    } else if (event.key === "Escape" && selected) {
      document
        .querySelector<HTMLElement>(`[data-queue-row="${selected.id}"]`)
        ?.focus()
    }
  })

  // After a decision or a skip the card is gone: move focus to the next card's heading,
  // or to the "Queue clear" message, so a keyboard or screen-reader user keeps their place.
  const refocus = React.useRef(false)
  const pendingRefocusId = React.useRef<string | null>(null)
  const clearMessage = React.useRef<HTMLParagraphElement>(null)
  React.useEffect(() => {
    if (state.status !== "ready") return
    if (!refocus.current && !pendingRefocusId.current) return

    if (pendingRefocusId.current) {
      if (selected?.id !== pendingRefocusId.current && state.intents.length > 0)
        return
      pendingRefocusId.current = null
    }

    const target = selected
      ? document.getElementById(`card-${selected.id}`)
      : clearMessage.current
    if (!target) return
    refocus.current = false
    target.focus()
  }, [state, selected])

  /** The one after `id` in the list, then round to the first. Undefined when nothing else waits. */
  const nextAfter = (id: string) =>
    intents.length > 1
      ? intents[
          (intents.findIndex((intent) => intent.id === id) + 1) % intents.length
        ]?.id
      : undefined

  const decided = (
    { id, kind }: PendingIntent,
    text: string,
    execution?: GateDecisionResult["execution"],
    tapped?: string,
    link?: { href: string; label: string }
  ) => {
    refocus.current = true
    setUndoable(execution === "executed" ? tapped : undefined)
    // An approval whose write did not run says so instead of "Approved".
    const banner = queueBanner(execution, kind)
    setNotRun(banner)
    setMessage(
      banner
        ? null
        : {
            text: execution === "executed" ? "Approved and done" : text,
            settled: link === undefined,
            ...(link === undefined ? {} : { link }),
          }
    )
    remove(id)
    refreshCount()
    setSelectedId(nextAfter(id))
  }

  const replaced = (id: string, text: string) => {
    pendingRefocusId.current = id
    setUndoable(undefined)
    setNotRun(null)
    setMessage({ text, settled: false })
    setSelectedId(id)
    reload()
  }

  const canBatch = enoughToBatch(intents, passkeyEnrolled !== false)

  const closeBatch = () => {
    setBatching(false)
    setSelectedId(undefined)
    setNotRun(null)
    setMessage(null)
    reload()
    refreshCount()
  }

  const skip = (id: string) => {
    refocus.current = true
    setSelectedId(nextAfter(id))
  }

  return (
    <>
      <header className="flex items-baseline justify-between gap-3">
        <h1 className="text-xl font-semibold tracking-tight">Queue</h1>
        {selected && !batching ? (
          <div className="flex items-center gap-3">
            {canBatch ? (
              <Button
                variant="outline"
                className="min-h-11 md:pointer-fine:min-h-8"
                onClick={() => {
                  setMessage(null)
                  setNotRun(null)
                  setBatching(true)
                }}
              >
                Approve several
              </Button>
            ) : null}
            <p className="text-sm text-muted-foreground">
              {position} of {intents.length}
              {state.status === "ready" && state.total !== undefined
                ? ` newest, ${String(state.total)} in all`
                : ""}
            </p>
          </div>
        ) : null}
      </header>
      {message ? (
        <OutcomeLine
          role="status"
          icon={message.settled ? <CircleCheck /> : <CircleAlert />}
        >
          {message.text}
          {message.link === undefined ? null : (
            <>
              {" "}
              <Link
                href={message.link.href}
                className="inline-flex min-h-11 items-center underline underline-offset-4"
              >
                {message.link.label}
              </Link>
            </>
          )}
        </OutcomeLine>
      ) : null}
      {message && undoable !== undefined ? (
        <UndoAfterTap
          key={undoable}
          intentId={undoable}
          onSignedOut={goToUnlock}
        />
      ) : null}
      {gone && !batching ? (
        <OutcomeLine role="status" icon={<CircleAlert />}>
          That change is no longer waiting. Showing the oldest one that is.
        </OutcomeLine>
      ) : null}
      {notRun ? (
        <ExecOutcomeBanner outcome={notRun.outcome} text={notRun.text} />
      ) : null}
      {offline && state.status === "ready" && intents.length > 0 ? (
        <Alert role="status">
          <AlertDescription>
            <b>Offline.</b> Approvals need a connection.
            {` Cards below were loaded at ${clockTime(now)} and can’t be approved until the Mac is reachable.`}
          </AlertDescription>
        </Alert>
      ) : null}
      {state.status === "loading" ? (
        <>
          <p role="status" className="sr-only">
            Loading the queue…
          </p>
          <QueueCardSkeleton />
        </>
      ) : null}
      {state.status === "unreachable" ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-sm">
            Couldn&apos;t load the queue.
          </p>
          <Button variant="outline" className="min-h-11" onClick={reload}>
            Retry
          </Button>
        </div>
      ) : null}
      {!batching && state.status === "ready" && intents.length === 0 ? (
        <div className="flex flex-col items-start gap-2">
          <p
            ref={clearMessage}
            role="status"
            tabIndex={-1}
            className="text-sm outline-none"
          >
            Queue clear. Every decision is in Activity.
          </p>
          <Link
            href="/"
            className="inline-flex min-h-11 items-center text-sm underline"
          >
            Back to Today
          </Link>
        </div>
      ) : null}
      {batching ? (
        <QueueBatch
          intents={intents}
          now={now}
          todos={todos}
          offline={offline}
          passkey={passkeyEnrolled !== false}
          onClose={closeBatch}
          onUnauthenticated={goToUnlock}
        />
      ) : selected ? (
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 md:grid-cols-[minmax(220px,300px)_1fr]">
          <ul className="hidden flex-col gap-2 md:flex">
            {intents.map((intent) => (
              <QueueRow
                key={intent.id}
                intent={intent}
                now={now}
                todos={todos}
                selected={intent.id === selected.id}
                onSelect={() => setSelectedId(intent.id)}
              />
            ))}
          </ul>
          <ApprovalCard
            key={selected.id}
            intent={selected}
            now={now}
            todos={todos}
            passkeyEnrolled={passkeyEnrolled !== false}
            onDecided={(...how) => decided(selected, ...how)}
            onReplaced={replaced}
            onSkip={intents.length > 1 ? () => skip(selected.id) : undefined}
            onHeld={setDeciding}
          />
        </div>
      ) : null}
    </>
  )
}

export { ApprovalCard, QueueView }
