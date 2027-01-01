"use client"

import Link from "next/link"
import * as React from "react"
import { NEXT_FOCUS } from "@/hooks/use-kept-focus"
import { CircleCheck, CircleSlash } from "lucide-react"

import type {
  EmailRepliesChoice,
  GateDecisionResult,
  GatePrepareApproval,
} from "@eido/schemas"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { Field, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@eido/ui/components/sheet"
import { Skeleton } from "@eido/ui/components/skeleton"
import { ApprovalAbout, ApprovalNotes } from "@/components/approval-about"
import {
  AskedBy,
  BodyLoadedProvider,
  Folds,
  goToUnlock,
  NotShown,
  WholeProvider,
  useAnyFolded,
  useBodiesLoaded,
  WhyItWaits,
} from "@/components/approval-parts"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { ReadProblem } from "@/components/day-section"
import { ExactTitle, UnseenNote } from "@/components/exact"
import { FromRoutine } from "@/components/from-routine"
import { InfoTip } from "@/components/info-tip"
import { InjectionFlag } from "@/components/injection-flag"
import { MailSignals } from "@/components/mail-signals"
import {
  ApprovalBody,
  confirmFieldLabel,
  confirmValueText,
  QueueFactsProvider,
} from "@/components/queue-bodies"
import { QueueEditSheet } from "@/components/queue-edit-sheet"
import { useReachability } from "@/components/reachability"
import { RepliesChoice, RepliesSaid } from "@/components/replies-choice"
import { useUnsavedWork, type ThingSize } from "@/components/things/context"
import { FlowLine } from "@/components/things/marks"
import { OutcomeLine, ProblemLine, RunningLine } from "@/components/trace-lines"
import { useKeydown } from "@/hooks/use-keydown"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { heldBecause, saysMore, warnsAnew } from "@/lib/approval/about"
import { useSecondPressOver } from "@/hooks/use-second-press"
import {
  prepareApproval,
  strengthOf,
  strengthOnceEdited,
  tapEffect,
  type ApprovalFailure,
} from "@/lib/approval/sign"
import { confirmStep } from "@/lib/approval/confirm"
import { authenticatorCopy, useAuthenticatorLabel } from "@/lib/authenticator"
import { enrolUrl } from "@/lib/enrol"
import { actOf, type Act } from "@/lib/queue/acts"
import { confirmFieldIntent, editIntent, rejectIntent } from "@/lib/queue/api"
import {
  buildCard,
  mailMessageSha256,
  parseConfirmField,
  REJECT_REASONS,
  SWIPE_LABEL_PX,
  SWIPE_START_PX,
  swipeOutcome,
  swipeStyle,
} from "@/lib/queue/card"
import {
  buildEditedIntent,
  editableFields,
  editRefusal,
  hasEditForm,
  type EditRefusal,
} from "@/lib/queue/edit"
import { changedReplies, repliesIn } from "@/lib/queue/email-replies"
import { lapsesText } from "@/lib/queue/lapsed"
import { settledNote, type ThingsTodos } from "@/lib/queue/todos"
import { isInteractiveTarget } from "@/lib/shortcuts"
import { thingHref } from "@/lib/things"
import { describeKind, type PendingIntent } from "@/lib/today"

/** How a proposal left the list, in the words the row it leaves behind needs. */
export type Decision =
  | {
      kind: "approved"
      /** What ran: another one than what waited when the owner edited it first. */
      intentId: string
      act: Act
      title: string
      execution: GateDecisionResult["execution"]
    }
  | { kind: "turned-down"; act: Act; title: string }
  | { kind: "already-decided"; title: string }
  /** Its time was up before the owner decided. `why` is the gate's sentence. */
  | { kind: "lapsed"; intentId: string; title: string; why: string }
  /** The owner's access rules changed since it was asked, and no longer let it be done. */
  | { kind: "let-go"; title: string; party: string }

type CardState =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "mismatch" }
  | { status: "ready"; prepared: GatePrepareApproval }

type Action =
  | { status: "idle" }
  | { status: "signing" }
  | { status: "cancelled" }
  | { status: "error"; message: string }
  /** The gate held another payload than the one that was on screen: it is shown as it is now. */
  | { status: "changed" }
  /** The gate no longer takes what is on screen, so it has to be read again before another try. */
  | { status: "refused"; message: string }

type RejectCode = (typeof REJECT_REASONS)[number]["code"]

function TurnDownSheet({
  open,
  busy,
  onChoose,
  onOpenChange,
}: {
  open: boolean
  busy: boolean
  onChoose: (code: RejectCode | undefined) => void
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom">
        <SheetHeader>
          <SheetTitle>Turn down</SheetTitle>
          <SheetDescription>Why?</SheetDescription>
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
            No reason
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}

const SWIPE_HINT_KEY = "eido.waiting.swipe-hint"
const SWIPE_HINT_MS = 6_000

/** The first card on a touch screen that a swipe works on; never again on this device. */
function hintIsDue(): boolean {
  try {
    return (
      window.matchMedia("(pointer: coarse)").matches &&
      window.localStorage.getItem(SWIPE_HINT_KEY) === null
    )
  } catch {
    return false
  }
}

/** What a swipe does, said once and for a moment. The buttons say it to everybody else. */
function SwipeHint({ right, left }: { right: string; left?: string }) {
  const [shown, setShown] = React.useState(hintIsDue)
  React.useEffect(() => {
    if (!shown) return
    try {
      window.localStorage.setItem(SWIPE_HINT_KEY, "1")
    } catch {
      // Storage is blocked or full: it is said once more another time.
    }
    const timer = setTimeout(() => setShown(false), SWIPE_HINT_MS)
    return () => clearTimeout(timer)
  }, [shown])
  if (!shown) return null
  return (
    <p
      aria-hidden
      data-slot="swipe-hint"
      className="text-center text-sm text-muted-foreground"
    >
      Swipe right to {right}
      {left === undefined ? null : `, left to ${left}`}
    </p>
  )
}

/** In a narrow card the decision has a row to itself, and the other buttons share the next. */
const ACTION =
  "min-h-11 flex-1 px-3.5 text-base @md:flex-none @md:px-4 @md:text-sm"
const DECISION = `${ACTION} basis-full`

/** Which way a touch drags the card. A mouse selects the text instead. */
function useSwipe({
  off,
  onRight,
  onLeft,
}: {
  /** The owner is signing, editing or choosing a reason: a swipe decides nothing now. */
  off: boolean
  onRight: () => void
  onLeft: () => void
}) {
  const [dx, setDx] = React.useState(0)
  const [dragging, setDragging] = React.useState(false)
  const start = React.useRef<{ x: number; pointer: number } | null>(null)
  const reducedMotion = useReducedMotion()
  const stop = () => {
    start.current = null
    setDragging(false)
    setDx(0)
  }
  /** React also hands over what happens in a sheet opened from the card, which stands outside it. */
  const isMine = ({ target, currentTarget }: React.PointerEvent) =>
    !off && target instanceof Node && currentTarget.contains(target)
  return {
    dx: off ? 0 : dx,
    props: {
      style: swipeStyle(off ? 0 : dx, dragging, reducedMotion),
      onPointerDown: (event: React.PointerEvent) => {
        // A second finger is a pinch or a slip, never a decision.
        if (start.current !== null) return stop()
        if (event.pointerType === "mouse" || !event.isPrimary || !isMine(event))
          return
        start.current = { x: event.clientX, pointer: event.pointerId }
      },
      onPointerMove: (event: React.PointerEvent) => {
        if (start.current?.pointer !== event.pointerId) return
        // Released outside the card before it became a swipe, so no pointerup arrived here.
        if (event.buttons === 0 || !isMine(event)) return stop()
        const moved = event.clientX - start.current.x
        if (!dragging) {
          if (Math.abs(moved) < SWIPE_START_PX) return
          // Only a swipe takes the pointer: a captured press never clicks the button under it.
          event.currentTarget.setPointerCapture(event.pointerId)
          setDragging(true)
        }
        setDx(moved)
      },
      onPointerUp: (event: React.PointerEvent) => {
        if (start.current?.pointer !== event.pointerId) return
        const outcome = isMine(event) ? swipeOutcome(dx) : "none"
        stop()
        if (outcome === "approve") onRight()
        if (outcome === "reject") onLeft()
      },
      onPointerCancel: stop,
    },
  }
}

/** The signed payload of one proposal, read when it opens and again when the owner asks. */
function usePrepared(
  intentId: string,
  onReady: (title: string) => void,
  onLapsed: (why: string) => void
) {
  const [card, setCard] = React.useState<CardState>({ status: "loading" })
  const [reads, setReads] = React.useState(0)
  const ready = React.useEffectEvent(onReady)
  const lapsed = React.useEffectEvent(onLapsed)
  React.useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      const result = await prepareApproval(intentId, controller.signal)
      if (controller.signal.aborted) return
      if (!result.ok && result.error.code === "unauthenticated")
        return goToUnlock()
      if (!result.ok && result.error.code === "lapsed")
        return lapsed(result.error.message)
      if (!result.ok)
        return setCard({
          status:
            result.error.code === "payload_changed" ? "mismatch" : "failed",
        })
      setCard({ status: "ready", prepared: result.value })
      const view = buildCard(result.value.kind, result.value.payload)
      if (view !== undefined) ready(view.short ?? view.title)
    })()
    return () => controller.abort()
  }, [intentId, reads])
  return {
    card,
    mismatch: () => setCard({ status: "mismatch" }),
    reload: () => {
      setCard({ status: "loading" })
      setReads((n) => n + 1)
    },
  }
}

type ApprovalCardProps = {
  intent: PendingIntent
  now: Date
  /** "Claude asked, 9:12 AM". */
  asked: string
  /** What Things calls the to-dos proposals name by id; shown beside the payload, never in it. */
  todos: ThingsTodos
  size: ThingSize
  /** It took the place of one that was decided or skipped; the owner did not open it. */
  cameUp: boolean
  /** False only when the gate says this device has no passkey; unknown counts as enrolled. */
  passkeyEnrolled: boolean
  /** Whether a key press is meant for the card this stands in. */
  isKey: (event: KeyboardEvent) => boolean
  /** What the signed payload calls it, once it is read. */
  onTitle: (title: string) => void
  onDecided: (decision: Decision) => void
  /** The edit replaced this intent with a new pending one that was not approved. */
  onReplaced: (newIntentId: string, message: string) => void
  /** Leaves this one waiting and shows the next. Absent when nothing else waits. */
  onSkip?: () => void
  /** True while the owner is signing, editing or choosing a reason, so nothing may move under them. */
  onHeld: (held: boolean) => void
}

/**
 * One approval, open: where it goes, exactly what will happen from the signed payload, the action
 * by its verb, and who asked folded under it.
 */
export function ApprovalCard(props: ApprovalCardProps) {
  return (
    <Folds>
      <OpenApproval {...props} />
    </Folds>
  )
}

function OpenApproval({
  intent,
  now,
  asked,
  todos,
  size,
  cameUp,
  passkeyEnrolled,
  isKey,
  onTitle,
  onDecided,
  onReplaced,
  onSkip,
  onHeld,
}: ApprovalCardProps) {
  const copy = authenticatorCopy(useAuthenticatorLabel())
  const { card, mismatch, reload } = usePrepared(intent.id, onTitle, (why) =>
    onDecided({
      kind: "lapsed",
      intentId: intent.id,
      title: describeKind(intent.kind),
      why,
    })
  )
  const [action, setAction] = React.useState<Action>({ status: "idle" })
  const [turnDownOpen, setTurnDownOpen] = React.useState(false)
  const [editOpen, setEditOpen] = React.useState(false)
  const [editError, setEditError] = React.useState<EditRefusal | null>(null)
  /** The corrected value of a confirm card while its field is open; null while it is not. */
  const [correction, setCorrection] = React.useState<string | null>(null)
  /** What the owner set for the replies to this email, before they approve it. */
  const [picked, setPicked] = React.useState<EmailRepliesChoice>()
  const article = React.useRef<HTMLElement>(null)
  const bodies = useBodiesLoaded()

  const prepared = card.status === "ready" ? card.prepared : undefined
  const proposed = React.useMemo(
    () => prepared && repliesIn(prepared.payload),
    [prepared]
  )
  const replies = changedReplies(proposed, picked)
  useUnsavedWork(replies !== undefined)
  const isConfirm = intent.kind === "confirm.field"
  const confirmData = React.useMemo(
    () =>
      isConfirm && prepared ? parseConfirmField(prepared.payload) : undefined,
    [isConfirm, prepared]
  )
  const view = React.useMemo(
    () => prepared && buildCard(prepared.kind, prepared.payload, now, prepared),
    [prepared, now]
  )
  const facts = React.useMemo(() => ({ now, todos }), [now, todos])
  const act = actOf(intent.kind, prepared?.payload ?? "")
  const title = view?.title ?? describeKind(intent.kind)
  const todo = view?.todoId === undefined ? undefined : todos.get(view.todoId)
  const settled = settledNote(todo)
  const lapsesAt = prepared?.lapsesAt ?? intent.lapsesAt
  const onLapsed = (why: string, intentId = intent.id) =>
    onDecided({ kind: "lapsed", intentId, title, why })
  // Nothing is left to complete, cancel or schedule. A finished to-do can still be edited, unless
  // Things no longer has it.
  const turnDownFirst =
    settled !== undefined &&
    (intent.kind !== "things.update_todo" || todo?.status === "gone")
  const messageSha256 =
    prepared && mailMessageSha256(prepared.kind, prepared.payload)
  const routine = prepared?.routine ?? intent.routine

  const busy = action.status === "signing"
  const held =
    busy ||
    editOpen ||
    turnDownOpen ||
    correction !== null ||
    replies !== undefined
  React.useEffect(() => {
    if (!held) return
    onHeld(true)
    return () => onHeld(false)
  }, [held, onHeld])

  const offline = useReachability() === "unreachable"
  // A confirm card that cannot be read whole has nothing to confirm.
  const readable = isConfirm ? confirmData !== undefined : view !== undefined
  const strength = strengthOf(prepared ?? intent)
  const pressable = useSecondPressOver(
    card.status === "loading" ? null : card,
    cameUp
  )
  // What it goes to may come later than the rest, and is what the press is for.
  const read = useSecondPressOver(
    prepared !== undefined && bodies.isLoaded(prepared) ? card : null,
    cameUp
  )
  const mayApprove =
    !isConfirm &&
    readable &&
    prepared !== undefined &&
    heldBecause(prepared) === undefined &&
    bodies.isLoaded(prepared) &&
    !busy &&
    !offline &&
    action.status !== "refused" &&
    (strength === "tap" || passkeyEnrolled)
  const canApprove = mayApprove && pressable && read
  const canTurnDown = !isConfirm && !busy && !offline && pressable
  const canConfirm = isConfirm && readable && !busy && !offline && pressable
  const canEdit =
    !isConfirm &&
    prepared !== undefined &&
    readable &&
    !busy &&
    !offline &&
    pressable &&
    // Without a passkey, an edit that needs one would leave a change nobody here can approve.
    (passkeyEnrolled || strengthOnceEdited(prepared) === "tap") &&
    editableFields(prepared.payload).length > 0

  /** Answers a refusal that means more for the card than words. False for any other. */
  const answered = (
    { code, message }: ApprovalFailure,
    { party }: GatePrepareApproval
  ): boolean => {
    switch (code) {
      case "unauthenticated":
        goToUnlock()
        return true
      case "already_decided":
        onDecided({ kind: "already-decided", title })
        return true
      case "lapsed":
        onLapsed(message)
        return true
      // The gate's one meaning of this here.
      case "forbidden":
        onDecided({ kind: "let-go", title, party })
        return true
      case "changed":
        setCorrection(null)
        setAction({ status: "changed" })
        reload()
        return true
      case "payload_changed":
        setAction({ status: "idle" })
        mismatch()
        return true
      default:
        return false
    }
  }

  const approve = async () => {
    if (prepared === undefined) return
    // What they set is a part of the email, so it is saved first and then signed with it.
    if (replies !== undefined) return submitEdit({})
    setAction({ status: "signing" })
    const result = await confirmStep(prepared)
    if (result.ok)
      return onDecided({
        kind: "approved",
        intentId: intent.id,
        act,
        title,
        execution: result.value.execution,
      })
    if (answered(result.error, prepared)) return
    if (result.error.code === "cancelled")
      return setAction({ status: "cancelled" })
    if (result.error.code !== "verification_failed")
      return setAction({ status: "error", message: result.error.message })
    // Often the same proposal was opened somewhere else since, which ends what was read here.
    setAction({
      status: "refused",
      message:
        strength === "tap"
          ? "This one needs your passkey. Nothing was done yet."
          : "Your passkey wasn’t accepted. Nothing was done.",
    })
  }

  /** Shows what the gate holds now. Approving it is another press. */
  const readAgain = () => {
    setAction({ status: "idle" })
    reload()
  }

  const submitEdit = async (values: Record<string, string>) => {
    if (prepared === undefined) return
    const edited = buildEditedIntent(prepared.payload, values, replies)
    if (edited === undefined) return
    setEditError(null)
    setAction({ status: "signing" })
    const result = await editIntent(intent.id, edited)
    if (!result.ok) {
      if (result.error.code === "unauthenticated") return goToUnlock()
      setAction({ status: "idle" })
      if (result.error.code === "lapsed") {
        setEditOpen(false)
        return onLapsed(result.error.message)
      }
      if (
        result.error.code === "already_decided" ||
        result.error.code === "not_found"
      ) {
        setEditOpen(false)
        return onDecided({ kind: "already-decided", title })
      }
      const refusal = editRefusal(result.error)
      if (editOpen) return setEditError(refusal)
      // It was set on the card and not in the form, so the card says why.
      return setAction({
        status: "error",
        message: [refusal.message, refusal.detail]
          .filter((part) => part !== undefined)
          .join(" "),
      })
    }
    // The gate judged the edited one again, and nothing it says now is signed unseen.
    if (saysMore(result.value, prepared)) {
      setEditOpen(false)
      return onReplaced(
        result.value.intentId,
        warnsAnew(result.value, prepared)
          ? "Edit saved. It has a warning now, so it still waits."
          : "Edit saved. Read it again before you approve."
      )
    }
    const signed = await confirmStep(result.value)
    if (!signed.ok && signed.error.code === "unauthenticated")
      return goToUnlock()
    setEditOpen(false)
    if (signed.ok) {
      const { kind, payload } = result.value
      return onDecided({
        kind: "approved",
        intentId: result.value.intentId,
        act: actOf(kind, payload),
        title: buildCard(kind, payload)?.title ?? title,
        execution: signed.value.execution,
      })
    }
    if (signed.error.code === "lapsed")
      return onLapsed(signed.error.message, result.value.intentId)
    // The gate has already replaced this intent with the edited one, so the list reloads onto it.
    onReplaced(
      result.value.intentId,
      signed.error.code === "cancelled"
        ? `Edit saved. ${copy.subject} did not complete, so it still waits.`
        : signed.error.message
    )
  }

  const confirm = async () => {
    if (confirmData === undefined || prepared === undefined) return
    setAction({ status: "signing" })
    const result = await confirmFieldIntent(
      prepared,
      confirmData,
      correction ?? undefined
    )
    if (result.ok)
      return onDecided({
        kind: "approved",
        intentId: intent.id,
        act,
        title,
        execution: "executed",
      })
    if (answered(result.error, prepared)) return
    setAction({ status: "error", message: result.error.message })
  }

  const turnDown = async (code?: RejectCode) => {
    setAction({ status: "signing" })
    const result = await rejectIntent(intent.id, code)
    if (!result.ok && result.error.code === "unauthenticated")
      return goToUnlock()
    setTurnDownOpen(false)
    if (result.ok) return onDecided({ kind: "turned-down", act, title })
    if (result.error.code === "already_decided")
      return onDecided({ kind: "already-decided", title })
    if (result.error.code === "lapsed") return onLapsed(result.error.message)
    setAction({ status: "error", message: result.error.message })
  }

  const openEdit = () => {
    setEditError(null)
    setEditOpen(true)
  }
  const toggleCorrection = () =>
    setCorrection((current) =>
      current === null && confirmData !== undefined
        ? confirmValueText(confirmData.value)
        : null
    )

  /** What each key does now; undefined leaves the key alone. */
  const keyAction = (event: KeyboardEvent): (() => void) | undefined => {
    switch (event.key) {
      case "s":
        return busy || !pressable ? undefined : onSkip
      case "a":
        if (canApprove) return () => void approve()
        return canConfirm ? () => void confirm() : undefined
      case "c":
        return canConfirm ? () => void confirm() : undefined
      case "e":
        if (canEdit) return openEdit
        return canConfirm ? toggleCorrection : undefined
      case "r":
        return canTurnDown ? () => setTurnDownOpen(true) : undefined
      case "Enter":
        return isInteractiveTarget(event.target)
          ? undefined
          : () => article.current?.focus()
      default:
        return undefined
    }
  }
  useKeydown((event) => {
    if (event.repeat || !isKey(event)) return
    const run = keyAction(event)
    if (run === undefined) return
    event.preventDefault()
    run()
  })

  // A swipe is quick, so it decides nothing while a part of what it would sign is folded away.
  const folded = useAnyFolded()
  const canSwipeRight = (canApprove || canConfirm) && !folded
  const swipe = useSwipe({
    off: held,
    onRight: () => {
      if (!canSwipeRight) return
      if (canApprove) void approve()
      if (canConfirm) void confirm()
    },
    onLeft: () => {
      if (canTurnDown) setTurnDownOpen(true)
      if (isConfirm && pressable) onSkip?.()
    },
  })
  const swipeLabel =
    swipe.dx >= SWIPE_LABEL_PX
      ? canSwipeRight
        ? act.verb
        : (canApprove || canConfirm) && "Show all of it first"
      : swipe.dx > -SWIPE_LABEL_PX
        ? null
        : isConfirm
          ? onSkip && "Skip"
          : "Turn down"

  const turnDownButton = (
    <Button
      variant={turnDownFirst ? "default" : "ghost"}
      className={turnDownFirst ? DECISION : `${ACTION} text-muted-foreground`}
      disabled={!canTurnDown}
      aria-keyshortcuts="r"
      onClick={() => setTurnDownOpen(true)}
    >
      Turn down
    </Button>
  )

  return (
    <article
      ref={article}
      {...{ [NEXT_FOCUS]: "" }}
      id={`card-${intent.id}`}
      tabIndex={-1}
      aria-labelledby={`title-${intent.id}`}
      className="flex min-w-0 touch-pan-y flex-col gap-4 outline-none"
      {...swipe.props}
    >
      {/* The row over it says this where the list stands above it, not beside it. */}
      <h3
        id={`title-${intent.id}`}
        className="sr-only text-lg font-semibold break-words @3xl:not-sr-only"
      >
        <ExactTitle>{view?.short ?? title}</ExactTitle>
      </h3>
      {swipeLabel ? (
        <p aria-hidden className="text-sm font-semibold">
          {swipeLabel}
        </p>
      ) : null}
      {routine === undefined ? null : (
        <FromRoutine routine={routine} now={now} />
      )}
      <InjectionFlag injection={prepared?.injection ?? intent.injection} />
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
            Loading…
          </p>
          <Skeleton className="h-8 w-full rounded-full" />
          <Skeleton className="h-20 w-full" />
        </>
      ) : null}
      {card.status === "failed" || (prepared && !readable) ? (
        <ReadProblem text="Couldn't read what it would do." onRetry={reload} />
      ) : null}
      {card.status === "mismatch" ? (
        <div className="flex flex-col items-start gap-2">
          <ProblemLine>
            This does not match what eido stored. Nothing was done.
          </ProblemLine>
          <Button variant="outline" className="min-h-11" onClick={reload}>
            Read it again
          </Button>
        </div>
      ) : null}

      {prepared && readable ? (
        <>
          {settled ? (
            <OutcomeLine icon={<CircleCheck />}>{settled}</OutcomeLine>
          ) : null}
          {action.status === "changed" ? (
            <OutcomeLine>Changed. This is how it is now.</OutcomeLine>
          ) : null}
          {/* A confirm card goes nowhere: it only asks whether eido read this right. */}
          {isConfirm ? null : <FlowLine from="You" to={act.to} mark="waits" />}
          <QueueFactsProvider value={facts}>
            <WholeProvider value={size === "full"}>
              <BodyLoadedProvider value={bodies.report}>
                <ApprovalBody
                  intent={prepared}
                  said={act.to}
                  {...(proposed === undefined
                    ? {}
                    : {
                        replies: (
                          <RepliesChoice
                            party={prepared.party}
                            value={picked ?? proposed}
                            changed={replies !== undefined}
                            most={prepared.repliesMost}
                            disabled={!mayApprove}
                            onChange={setPicked}
                          />
                        ),
                      })}
                />
              </BodyLoadedProvider>
              <ApprovalAbout prepared={prepared} />
            </WholeProvider>
          </QueueFactsProvider>
          <WhyItWaits of={prepared} />
        </>
      ) : null}
      {correction !== null && confirmData ? (
        <Field>
          <FieldLabel htmlFor={`edit-field-${intent.id}`}>
            Correct {confirmFieldLabel(confirmData.field).toLowerCase()}
          </FieldLabel>
          <Input
            id={`edit-field-${intent.id}`}
            type="text"
            className="min-h-11"
            value={correction}
            onChange={(event) => setCorrection(event.target.value)}
            disabled={busy}
          />
          <UnseenNote text={correction} />
        </Field>
      ) : null}
      {busy ? (
        <RunningLine
          label={
            isConfirm
              ? "Confirming…"
              : strength === "tap"
                ? "Approving…"
                : "Waiting for your passkey"
          }
        />
      ) : null}
      {action.status === "cancelled" ? (
        <OutcomeLine icon={<CircleSlash />}>
          Cancelled. Nothing was done.
        </OutcomeLine>
      ) : null}
      {action.status === "error" ? (
        <ProblemLine>{action.message}</ProblemLine>
      ) : null}
      {action.status === "refused" ? (
        <div className="flex flex-col items-start gap-2">
          <ProblemLine>{action.message}</ProblemLine>
          <Button variant="outline" className="min-h-11" onClick={readAgain}>
            Read it again
          </Button>
        </div>
      ) : null}
      <NotShown />
      {prepared && readable ? (
        <ApprovalNotes prepared={prepared} onRetry={readAgain} />
      ) : null}
      {mayApprove && strength === "tap" ? (
        <p id={`effect-${intent.id}`} className="text-sm text-muted-foreground">
          {tapEffect([intent.kind])}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {turnDownFirst ? turnDownButton : null}
        {isConfirm ? (
          <ConfirmButton
            strength="tap"
            action="Confirm"
            className={DECISION}
            disabled={!canConfirm}
            aria-keyshortcuts="c"
            onConfirm={confirm}
          />
        ) : passkeyEnrolled || strength === "tap" ? (
          <ConfirmButton
            strength={strength}
            action={act.verb}
            variant={turnDownFirst ? "outline" : "default"}
            className={DECISION}
            disabled={!canApprove}
            aria-describedby={
              strength === "tap" ? `effect-${intent.id}` : undefined
            }
            aria-keyshortcuts="a"
            onConfirm={approve}
          />
        ) : (
          <Link
            href={enrolUrl(thingHref("waiting", { intent: intent.id }))}
            className={buttonVariants({ className: DECISION })}
          >
            Set up this device
          </Link>
        )}
        {isConfirm ? (
          <Button
            variant="outline"
            className={ACTION}
            disabled={!canConfirm}
            aria-keyshortcuts="e"
            aria-expanded={correction !== null}
            onClick={toggleCorrection}
          >
            {correction === null ? "Edit" : "Cancel edit"}
          </Button>
        ) : hasEditForm(intent.kind) ? (
          <Button
            variant="outline"
            className={ACTION}
            disabled={!canEdit}
            aria-expanded={editOpen}
            aria-keyshortcuts="e"
            onClick={openEdit}
          >
            Edit
          </Button>
        ) : null}
        {turnDownFirst || isConfirm ? null : turnDownButton}
        {isConfirm && onSkip ? (
          <Button
            variant="ghost"
            className={`${ACTION} text-muted-foreground`}
            disabled={busy || !pressable}
            aria-keyshortcuts="s"
            onClick={onSkip}
          >
            Skip
          </Button>
        ) : null}
      </div>
      {prepared ? (
        <div className="flex flex-col">
          {lapsesAt === undefined ? null : (
            <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <time dateTime={lapsesAt}>{lapsesText(lapsesAt, now)}</time>
              <InfoTip label="What lapsing means">
                {routine === undefined
                  ? "Nothing is done then, and it stops waiting. You can propose it again, unless its event has begun."
                  : "Nothing is done then, and it stops waiting. The next run of its routine makes a new one."}
              </InfoTip>
            </p>
          )}
          <AskedBy
            summary={asked}
            of={
              replies === undefined
                ? prepared
                : // Not what would be signed: the changed email gets a hash of its own.
                  { ...prepared, payloadHash: undefined }
            }
          />
        </div>
      ) : null}
      {canSwipeRight && !held ? (
        <SwipeHint
          right={act.verb.charAt(0).toLowerCase() + act.verb.slice(1)}
          left={isConfirm ? onSkip && "skip" : "turn down"}
        />
      ) : null}
      {prepared ? (
        <QueueEditSheet
          open={editOpen}
          intentId={intent.id}
          kind={intent.kind}
          payload={prepared.payload}
          strength={strengthOnceEdited(prepared)}
          why={
            <>
              {proposed === undefined ? null : (
                <RepliesSaid
                  party={prepared.party}
                  value={picked ?? proposed}
                  most={prepared.repliesMost}
                />
              )}
              <WhyItWaits of={prepared} />
            </>
          }
          busy={busy}
          refusal={editError}
          onSubmit={(values) => void submitEdit(values)}
          onOpenChange={setEditOpen}
        />
      ) : null}
      <TurnDownSheet
        open={turnDownOpen}
        busy={busy}
        onChoose={(code) => void turnDown(code)}
        onOpenChange={setTurnDownOpen}
      />
    </article>
  )
}
