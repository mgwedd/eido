"use client"

import * as React from "react"

import { Button } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import {
  FoldedText,
  Folds,
  NotShown,
  PayloadFields,
  Pieces,
} from "@/components/approval-parts"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { ReadProblem } from "@/components/day-section"
import { useReachability } from "@/components/reachability"
import { useOpenThing } from "@/components/things/context"
import { Dot, FlowLine } from "@/components/things/marks"
import { ProblemLine } from "@/components/trace-lines"
import { useRefreshOnReturn, keepShown } from "@/hooks/use-refresh-on-return"
import { dayTimeWithin, formatDayTime } from "@/lib/activity"
import {
  alteredView,
  decidedAgain,
  discardAltered,
  failureText,
  loadAltered,
  prepareResend,
  readFirst,
  resendNotice,
  settledNotice,
  type AlteredField,
  type AlteredLoad,
  type Notice,
} from "@/lib/altered-approval"
import { saysMore } from "@/lib/approval/about"
import { signApproval, type ApprovalFailure } from "@/lib/approval/sign"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { exact } from "@/lib/replies/plain"
import { cn } from "@eido/ui/lib/utils"

type Load = AlteredLoad | { status: "loading" }

type Action =
  | { status: "idle" }
  | { status: "busy"; doing: "send" | "discard" }
  | { status: "failed"; message: string }
  | ({ status: "settled" } & Notice)

export type AlteredApprovalProps = {
  intentId: string
  /** The owner chose, or had chosen elsewhere: the list can be read again. */
  onSettled: () => void
}

function goToUnlock() {
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )
}

/** The outcome in one line, once there is nothing left to choose. */
function Outcome({ ok, text }: Notice) {
  return (
    <p role="status" className="flex items-center gap-2.5 font-medium">
      <Dot mark={ok ? "so" : "stopped"} />
      {text}
    </p>
  )
}

/**
 * One version: its text as text, with the words that differ marked. What the owner approved they
 * may sign again, so what is folded of it is named beside the button.
 */
function Version({
  label,
  fields,
  stopped = false,
}: {
  label: string
  fields: readonly AlteredField[]
  stopped?: boolean
}) {
  const id = React.useId()
  return (
    <div>
      <p
        id={id}
        className={cn(
          "mb-1 text-sm",
          stopped ? "text-destructive" : "text-muted-foreground"
        )}
      >
        {label}
      </p>
      <div
        role="group"
        aria-labelledby={id}
        // It scrolls, so the keyboard has to reach it.
        {...(stopped ? { tabIndex: 0 } : {})}
        className={cn(
          "flex flex-col gap-2 rounded-xl bg-muted px-3.5 py-3 [overflow-wrap:anywhere] whitespace-pre-wrap",
          stopped &&
            "max-h-80 overflow-y-auto border border-destructive outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
        )}
      >
        {fields.map((field, index) => (
          <div
            key={`${field.label}-${String(index)}`}
            className="flex flex-col"
          >
            {fields.length > 1 && field.label !== "" ? (
              <span className="text-xs text-muted-foreground">
                {exact(field.label)}
              </span>
            ) : null}
            {stopped ? (
              <p>
                <Pieces pieces={field.pieces} stopped />
              </p>
            ) : (
              <FoldedText
                label={field.label || "What you approved"}
                pieces={field.pieces}
              />
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

/**
 * A change that was altered after the owner approved it, and was stopped: both versions from the
 * gate, and the choice between sending what they approved, with their passkey, and dropping it.
 */
export function AlteredApproval(props: AlteredApprovalProps) {
  return <Choice key={props.intentId} {...props} />
}

function Choice({ intentId, onSettled }: AlteredApprovalProps) {
  const [load, setLoad] = React.useState<Load>({ status: "loading" })
  const [reads, setReads] = React.useState(0)
  const [action, setAction] = React.useState<Action>({ status: "idle" })
  const offline = useReachability() === "unreachable"
  const open = useOpenThing()
  const busy = action.status === "busy"
  const again = React.useCallback(() => setReads((count) => count + 1), [])
  useRefreshOnReturn(again, { paused: busy || action.status === "settled" })

  React.useEffect(() => {
    const controller = new AbortController()
    void loadAltered(intentId, controller.signal).then((next) => {
      if (controller.signal.aborted) return
      if (next.status === "unauthenticated") return goToUnlock()
      setLoad(keepShown<Load>(next))
    })
    return () => controller.abort()
  }, [intentId, reads])

  if (action.status === "settled")
    return <Outcome ok={action.ok} text={action.text} />
  if (load.status === "loading" || load.status === "unauthenticated")
    return (
      <div role="status" className="flex flex-col gap-3">
        <span className="sr-only">Loading what changed</span>
        <Skeleton className="h-5 w-56" />
        <Skeleton className="h-24 w-full rounded-xl" />
      </div>
    )
  if (load.status === "settled") return <Outcome {...settledNotice()} />
  if (load.status !== "ready")
    return (
      <ReadProblem
        text={
          load.status === "offline"
            ? "Can't reach eido."
            : "Couldn't load what changed."
        }
        onRetry={again}
      />
    )

  const { altered } = load
  if (decidedAgain(altered)) return <Outcome {...settledNotice(altered)} />
  const view = alteredView(altered)

  const settle = (notice: Notice) => {
    setAction({ status: "settled", ...notice })
    onSettled()
  }
  const failed = async (error: ApprovalFailure) => {
    const { code } = error
    const message = failureText(error)
    if (code === "unauthenticated") return goToUnlock()
    // Nothing left this device, so what is on screen still stands.
    if (code === "cancelled" || code === "payload_changed")
      return setAction({ status: "failed", message })
    // The answer may have been lost after the gate acted, or the gate may have a new reason.
    const next = await loadAltered(altered.id, new AbortController().signal)
    if (next.status === "unauthenticated") return goToUnlock()
    if (next.status === "settled") return settle(settledNotice())
    if (next.status === "ready") {
      if (decidedAgain(next.altered)) return settle(settledNotice(next.altered))
      setLoad(next)
    }
    setAction({ status: "failed", message })
  }

  const send = async () => {
    setAction({ status: "busy", doing: "send" })
    const prepared = await prepareResend(altered)
    if (!prepared.ok) return failed(prepared.error)
    const { injection, rationale } = prepared.value
    if (
      readFirst(altered) ||
      injection !== undefined ||
      rationale !== undefined ||
      saysMore(prepared.value)
    ) {
      // There is more to it than is on screen, or the gate warns of something that is not (ADR
      // 0024): nothing is signed unseen.
      setAction({ status: "idle" })
      return open("waiting", { intent: prepared.value.intentId })
    }
    const signed = await signApproval(prepared.value)
    if (!signed.ok) return failed(signed.error)
    settle(resendNotice(signed.value.execution, prepared.value.kind))
  }

  const discard = async () => {
    setAction({ status: "busy", doing: "discard" })
    const result = await discardAltered(altered.id)
    if (!result.ok) return failed(result.error)
    settle({ ok: false, text: `Discarded. ${view.nothing}` })
  }

  const doing = action.status === "busy" ? action.doing : undefined
  return (
    <section className="@container flex min-w-0 flex-col gap-4">
      <Folds>
        <h3 className="font-semibold">{view.title}</h3>
        <FlowLine from="eido" to={view.to} mark="stopped" />
        {view.approved !== undefined && view.approved.length > 0 && (
          <Version
            label={`You approved this${altered.approvedAt === undefined ? "" : ` · ${formatDayTime(altered.approvedAt)}`}`}
            fields={view.approved}
          />
        )}
        {view.became !== undefined && (
          <Version
            label={
              view.approved === undefined
                ? "It says this now"
                : "Then it said this"
            }
            fields={view.became}
            stopped
          />
        )}
        {view.spoken !== "" && <p className="sr-only">{exact(view.spoken)}</p>}
        {view.same.length > 0 && <PayloadFields fields={view.same} />}
        <p className="text-sm text-muted-foreground">
          {[
            `Stopped ${dayTimeWithin(altered.stoppedAt)}.`,
            altered.resend === "may_have_run" ? undefined : view.nothing,
            view.hidden
              ? "What changed is a detail that is not shown here."
              : undefined,
            view.note,
          ]
            .filter((part) => part !== undefined)
            .join(" ")}
        </p>
        <NotShown />
        <div className="flex flex-wrap gap-2">
          {view.again === undefined ? null : readFirst(altered) ? (
            // There is more to it than is on screen: it is read and signed among what waits.
            <Button
              type="button"
              className="min-h-11 flex-1 basis-full @md:flex-none"
              disabled={busy || offline}
              aria-busy={doing === "send"}
              onClick={() => void send()}
            >
              {view.again}
            </Button>
          ) : (
            // Always signed, whatever the kind: the gate takes no tap for it (ADR 0024).
            <ConfirmButton
              type="button"
              strength="passkey"
              action={view.again}
              className="min-h-11 flex-1 basis-full @md:flex-none"
              disabled={busy || offline}
              busy={doing === "send"}
              onConfirm={send}
            />
          )}
          <Button
            type="button"
            variant="outline"
            className="min-h-11 flex-1 @md:flex-none"
            disabled={busy || offline}
            aria-busy={doing === "discard"}
            onClick={() => void discard()}
          >
            Discard
          </Button>
        </div>
      </Folds>
      {action.status === "failed" && (
        <ProblemLine>{action.message}</ProblemLine>
      )}
    </section>
  )
}
