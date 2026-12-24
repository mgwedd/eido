"use client"

import * as React from "react"
import Link from "next/link"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { Tabs, TabsList, TabsTrigger } from "@eido/ui/components/tabs"
import { Textarea } from "@eido/ui/components/textarea"
import type {
  CoreApiMailList,
  CoreApiMailLiveIntent,
  CoreApiReplyPreparation,
} from "@eido/schemas"
import { InjectionFlag } from "@/components/injection-flag"
import {
  ACTION,
  MailCard,
  unlockAgain,
  type Signing,
} from "@/components/mail-parts"
import { enrolUrl } from "@/lib/enrol"
import { proposeReply, replyFailure } from "@/lib/mail/api"
import {
  approvalFailure,
  approveReply,
  loadWaiting,
  shownReply,
  type ReplyMessage,
  type WaitingLoad,
} from "@/lib/mail/approve"
import { draftParts, hasGap } from "@/lib/mail/gaps"
import {
  differenceLine,
  endLine,
  intentStanding,
  proposedIntent,
  recipients,
  replyEnd,
  type ReplyPhase,
} from "@/lib/mail/reply"
import { rejectIntent } from "@/lib/queue/api"

type OwedReply = CoreApiMailList["needsReply"][number]

const NOTHING_SENT = "Nothing was sent."
const READING: ReplyPhase = { step: "working", label: "Reading the reply…" }
const LIVE_NOTE = "This thread already had a reply. Yours was not added."

const activityHref = (intentId: string) =>
  `/activity?intent=${encodeURIComponent(intentId)}`

type HeldIntent = Pick<CoreApiMailLiveIntent, "intentId" | "state"> & {
  kind?: string
}

/** The phase an intent the gate holds puts this page in, before its payload is read. */
function phaseOf(intent: HeldIntent, note: string | null): ReplyPhase {
  const standing = intentStanding(intent)
  if (standing === "closed") return { step: "draft", note }
  if (standing === "waiting") return READING
  return { step: "done", end: standing, intentId: intent.intentId, to: null }
}

function DraftText({ body }: { body: string }) {
  return (
    <div className="min-h-[132px] rounded-lg border bg-background p-3 text-sm break-words whitespace-pre-wrap">
      {draftParts(body).map((part, index) =>
        part.kind === "gap" ? (
          <mark
            key={index}
            className="rounded bg-approval px-1 text-approval-foreground"
          >
            {part.text}
          </mark>
        ) : (
          <React.Fragment key={index}>{part.text}</React.Fragment>
        )
      )}
    </div>
  )
}

function Recipient({ children }: { children: React.ReactNode }) {
  return (
    <p className="mb-2 text-[12.5px] break-all text-muted-foreground">
      To {children}
    </p>
  )
}

/** Signs, or sends a device with no passkey to get one. */
function ApproveButton({
  label,
  disabled,
  signing,
  onClick,
}: {
  label: string
  disabled: boolean
  signing: Signing
  onClick: () => void
}) {
  if (signing.enrolled === false)
    return (
      <Link
        href={enrolUrl("/mail")}
        className={buttonVariants({ className: ACTION })}
      >
        Enroll this device
      </Link>
    )
  return (
    <Button
      className={ACTION}
      disabled={disabled || signing.offline}
      onClick={onClick}
    >
      {label}
    </Button>
  )
}

export function ReplyComposer({
  item,
  preparation,
  signing,
  closing,
  onClose,
  onChanged,
}: {
  item: OwedReply
  preparation: CoreApiReplyPreparation
  signing: Signing
  /** "No reply needed" is being recorded. */
  closing: boolean
  onClose: () => void
  /** Something about this thread changed in core or the gate. */
  onChanged: () => void
}) {
  const { live, row, obligationId } = item
  const [phase, setPhase] = React.useState<ReplyPhase>(() =>
    live === null ? { step: "draft", note: null } : phaseOf(live, null)
  )
  const [choice, setChoice] = React.useState(0)
  const [edits, setEdits] = React.useState<Readonly<Record<number, string>>>({})
  const [editing, setEditing] = React.useState(false)
  const [copied, setCopied] = React.useState<string | null>(null)
  // One action at a time, held outside the render so a double click cannot propose twice.
  const busy = React.useRef(false)

  const { options } = preparation
  const text = edits[choice] ?? options[choice]?.body ?? ""
  const gaps = draftParts(text).filter((part) => part.kind === "gap")
  const incomplete = hasGap(text) || text.trim() === ""
  const copyOnly = preparation.copyOnly ?? item.copyOnly

  async function once(action: () => Promise<void>) {
    if (busy.current) return
    busy.current = true
    try {
      await action()
    } finally {
      busy.current = false
    }
  }

  function showWaiting(
    intentId: string,
    note: string | null,
    loaded: WaitingLoad
  ) {
    if (loaded.ok) {
      const { waiting } = loaded
      setPhase({ step: "waiting", intentId, waiting, note })
    } else if (loaded.code === "unauthenticated") {
      unlockAgain()
    } else if (loaded.code === "already_decided") {
      setPhase({ step: "done", end: "unconfirmed", intentId, to: null })
    } else {
      setPhase({
        step: "unread",
        intentId,
        note: approvalFailure(loaded.code, NOTHING_SENT),
      })
    }
  }

  const read = async (intentId: string, note: string | null) =>
    showWaiting(intentId, note, await loadWaiting(intentId))

  // A reply that already waits for this thread is shown from its own payload, not from the draft.
  const waitingId =
    live !== null && intentStanding(live) === "waiting" ? live.intentId : null
  const firstShown = React.useEffectEvent(showWaiting)
  React.useEffect(() => {
    if (waitingId === null) return
    const controller = new AbortController()
    void loadWaiting(waitingId, controller.signal).then((loaded) => {
      if (!controller.signal.aborted) firstShown(waitingId, null, loaded)
    })
    return () => controller.abort()
  }, [waitingId])

  /** Signs what `shown` says and nothing else. */
  async function sign(intentId: string, shown: ReplyMessage) {
    setPhase({ step: "working", label: "Waiting for your passkey…" })
    const outcome = await approveReply(intentId, shown)
    if (outcome.status === "approved") {
      setPhase({
        step: "done",
        end: replyEnd(shown.kind, outcome.execution),
        intentId,
        to: recipients(shown),
      })
    } else if (outcome.status === "different") {
      setPhase({
        step: "waiting",
        intentId,
        waiting: outcome.waiting,
        note: differenceLine(outcome.difference, outcome.waiting.message),
      })
    } else if (outcome.code === "unauthenticated") {
      unlockAgain()
    } else if (outcome.code === "already_decided") {
      setPhase({ step: "done", end: "unconfirmed", intentId, to: null })
    } else {
      const note = approvalFailure(outcome.code, NOTHING_SENT)
      setPhase(
        outcome.waiting === null
          ? { step: "unread", intentId, note }
          : { step: "waiting", intentId, waiting: outcome.waiting, note }
      )
    }
    onChanged()
  }

  async function propose(send: boolean) {
    setEditing(false)
    setPhase({
      step: "working",
      label: send ? "Preparing the approval…" : "Saving the draft…",
    })
    const answer = await proposeReply({ obligationId, body: text, send })
    if (!answer.ok) {
      if (answer.reason === "unauthenticated") return unlockAgain()
      if (answer.live !== undefined) {
        setPhase(phaseOf(answer.live, null))
        if (intentStanding(answer.live) === "waiting")
          await read(answer.live.intentId, LIVE_NOTE)
        return onChanged()
      }
      return setPhase({ step: "draft", note: replyFailure(answer.reason) })
    }
    const intent = proposedIntent(answer.value)
    if (intentStanding(intent) !== "waiting") {
      setPhase(phaseOf(intent, replyFailure("no_draft")))
      return onChanged()
    }
    if (send)
      return sign(intent.intentId, shownReply(row.kind, preparation.to, text))
    await read(intent.intentId, null)
    onChanged()
  }

  async function discard(intentId: string) {
    const before = phase
    setPhase({ step: "working", label: "Discarding…" })
    const result = await rejectIntent(intentId)
    if (result.ok) {
      setPhase({ step: "draft", note: null })
    } else if (result.error.code === "unauthenticated") {
      unlockAgain()
    } else if (result.error.code === "already_decided") {
      setPhase({ step: "done", end: "unconfirmed", intentId, to: null })
    } else {
      const note = "It was not discarded. Try again."
      setPhase(
        before.step === "waiting" || before.step === "unread"
          ? { ...before, note }
          : READING
      )
    }
    onChanged()
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied("Copied.")
    } catch {
      setCopied("Could not copy. Select the text instead.")
    }
  }

  if (phase.step === "working")
    return (
      <MailCard aria-busy="true">
        <DraftText body={text} />
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          {phase.label}
        </p>
      </MailCard>
    )

  if (phase.step === "done")
    return (
      <MailCard>
        <div className="flex flex-wrap items-center gap-3">
          <p
            role={
              phase.end === "sent" || phase.end === "saved" ? "status" : "alert"
            }
            className="text-sm"
          >
            {endLine(phase.end, phase.to)}
          </p>
          <Link
            href={activityHref(phase.intentId)}
            className={buttonVariants({
              variant: "outline",
              className: ACTION,
            })}
          >
            Open in Activity
          </Link>
          {phase.end === "failed" || phase.end === "refused" ? (
            <Button
              variant="outline"
              className={ACTION}
              onClick={() => setPhase({ step: "draft", note: null })}
            >
              Back to the drafts
            </Button>
          ) : null}
        </div>
      </MailCard>
    )

  if (phase.step === "unread")
    return (
      <MailCard>
        <p role="alert" className="text-sm text-destructive">
          {phase.note}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            variant="outline"
            className={ACTION}
            onClick={() =>
              void once(async () => {
                setPhase(READING)
                await read(phase.intentId, null)
              })
            }
          >
            Check again
          </Button>
          <Button
            variant="outline"
            className={ACTION}
            disabled={signing.offline}
            onClick={() => void once(() => discard(phase.intentId))}
          >
            Discard
          </Button>
        </div>
      </MailCard>
    )

  if (phase.step === "waiting") {
    const { message, injection } = phase.waiting
    return (
      <MailCard>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <p
            role="status"
            className="text-xs font-semibold text-muted-foreground"
          >
            {message.kind === "email.draft"
              ? "Draft waiting for your approval"
              : "Reply waiting for your approval"}
          </p>
          <InjectionFlag injection={injection} />
        </div>
        <Recipient>{recipients(message)}</Recipient>
        <div className="min-h-[132px] rounded-lg border bg-background p-3 text-sm break-words whitespace-pre-wrap">
          {message.text}
        </div>
        {phase.note === null ? null : (
          <p role="alert" className="mt-3 text-sm text-status-warn">
            {phase.note}
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <ApproveButton
            label={
              message.kind === "email.draft"
                ? "Approve and save"
                : "Approve and send"
            }
            disabled={false}
            signing={signing}
            onClick={() => void once(() => sign(phase.intentId, message))}
          />
          <Button
            variant="outline"
            className={ACTION}
            disabled={signing.offline}
            onClick={() => void once(() => discard(phase.intentId))}
          >
            Discard
          </Button>
        </div>
      </MailCard>
    )
  }

  return (
    <MailCard>
      {options.length > 1 ? (
        <Tabs
          value={choice}
          onValueChange={(value: unknown) => {
            if (typeof value !== "number") return
            setChoice(value)
            setEditing(false)
            setCopied(null)
          }}
          className="mb-3"
        >
          <TabsList
            aria-label="Drafts"
            className="h-auto! max-w-full border bg-transparent max-md:w-full"
          >
            {options.map((option, index) => (
              <TabsTrigger
                key={index}
                value={index}
                className="min-h-10 min-w-0 px-3 font-normal whitespace-normal max-md:flex-auto max-md:px-1 max-md:text-[13px] md:min-h-7.5 md:flex-none data-active:bg-muted!"
              >
                {option.outcome}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      ) : null}
      {copyOnly === undefined || copyOnly === null ? (
        preparation.to === null ? null : (
          <Recipient>{preparation.to}</Recipient>
        )
      ) : (
        <p role="status" className="mb-2 text-[12.5px] text-muted-foreground">
          {copyOnly === "group"
            ? "Group conversation: copy the reply and send it yourself."
            : "Eido cannot send to this conversation: copy the reply and send it yourself."}
        </p>
      )}
      {editing ? (
        <Textarea
          aria-label="Reply"
          autoFocus
          className="min-h-[132px] rounded-lg border-border bg-background p-3 text-sm"
          value={text}
          onChange={(event) =>
            setEdits({ ...edits, [choice]: event.target.value })
          }
        />
      ) : (
        <DraftText body={text} />
      )}
      {gaps.length > 0 ? (
        <p role="status" className="mt-2 text-[12.5px] text-muted-foreground">
          Fill in first: {gaps.map((gap) => gap.text).join(", ")}
        </p>
      ) : null}
      {phase.note === null ? null : (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {phase.note}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {copyOnly === undefined || copyOnly === null ? (
          <ApproveButton
            label="Approve and send"
            disabled={incomplete || closing}
            signing={signing}
            onClick={() => void once(() => propose(true))}
          />
        ) : (
          <Button
            className={ACTION}
            disabled={incomplete}
            onClick={() => void copy()}
          >
            Copy
          </Button>
        )}
        <Button
          variant="outline"
          className={ACTION}
          onClick={() => {
            setEditing(!editing)
            setCopied(null)
          }}
        >
          {editing ? "Done editing" : "Edit"}
        </Button>
        {row.kind === "mail" ? (
          <Button
            variant="outline"
            className={ACTION}
            disabled={incomplete || closing || signing.offline}
            onClick={() => void once(() => propose(false))}
          >
            Save as draft
          </Button>
        ) : null}
        <Button
          variant="outline"
          className={`${ACTION} md:ml-auto`}
          disabled={closing || signing.offline}
          onClick={onClose}
        >
          No reply needed
        </Button>
      </div>
      {copied === null ? null : (
        <p role="status" className="mt-2 text-sm text-muted-foreground">
          {copied}
        </p>
      )}
    </MailCard>
  )
}
