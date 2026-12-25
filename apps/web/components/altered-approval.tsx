"use client"

import * as React from "react"

import { Button } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { Folds, NotShown, PayloadFields } from "@/components/approval-parts"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { useReachability } from "@/components/reachability"
import { useOpenThing } from "@/components/things/context"
import { Dot, FlowLine } from "@/components/things/marks"
import { useRefreshOnReturn, keepShown } from "@/hooks/use-refresh-on-return"
import { formatDayTime } from "@/lib/activity"
import {
  alteredView,
  decidedAgain,
  discardAltered,
  failureText,
  loadAltered,
  prepareResend,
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

/** One version: its text as text, with the words that differ marked. */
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
        tabIndex={0}
        className={cn(
          "flex max-h-80 flex-col gap-2 overflow-y-auto rounded-xl bg-muted px-3.5 py-3 [overflow-wrap:anywhere] whitespace-pre-wrap outline-none focus-visible:ring-3 focus-visible:ring-ring/30",
          stopped && "border border-destructive"
        )}
      >
        {fields.map((field, index) => (
          <div key={`${field.label}-${String(index)}`}>
            {fields.length > 1 && field.label !== "" ? (
              <span className="block text-xs text-muted-foreground">
                {exact(field.label)}
              </span>
            ) : null}
            {/* Isolated, so a direction mark in the text cannot reorder what is around it. */}
            <bdi>
              {field.pieces.map((piece, at) =>
                piece.changed ? (
                  <mark
                    key={at}
                    className={cn(
                      "rounded-sm box-decoration-clone px-1 font-semibold",
                      stopped
                        ? "bg-destructive text-background"
                        : "bg-border text-foreground"
                    )}
                  >
                    {exact(piece.text)}
                  </mark>
                ) : (
                  <React.Fragment key={at}>{exact(piece.text)}</React.Fragment>
                )
              )}
            </bdi>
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
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="alert">
          {load.status === "offline"
            ? "Can't reach eido."
            : "eido could not show what changed."}
        </p>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={again}
        >
          Try again
        </Button>
      </div>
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
    if (altered.approved?.cut || saysMore(prepared.value)) {
      // There is more to read than fits here, and nothing is signed unseen.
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
      <Folds>
        {view.same.length > 0 && <PayloadFields fields={view.same} />}
        <p className="text-sm text-muted-foreground">
          {[
            `Stopped ${formatDayTime(altered.stoppedAt)}.`,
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
          {view.again === undefined ? null : altered.approved?.cut ? (
            // Too long to show whole here: it is read and signed among what waits.
            <Button
              type="button"
              className="min-h-11 flex-1 @md:flex-none"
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
              className="min-h-11 flex-1 @md:flex-none"
              disabled={busy || offline}
              busy={doing === "send"}
              onConfirm={send}
            />
          )}
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={busy || offline}
            aria-busy={doing === "discard"}
            onClick={() => void discard()}
          >
            Discard
          </Button>
        </div>
      </Folds>
      {action.status === "failed" && (
        <p role="alert" className="text-sm text-destructive">
          {action.message}
        </p>
      )}
    </section>
  )
}
