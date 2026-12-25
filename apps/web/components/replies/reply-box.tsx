"use client"

import * as React from "react"
import Link from "next/link"
import { confirmFor, type CoreApiReplyPreparation } from "@eido/schemas"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { Textarea } from "@eido/ui/components/textarea"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { Folds, NotShown, PayloadFields } from "@/components/approval-parts"
import { ReadProblem } from "@/components/day-section"
import { Exact, UnseenNote } from "@/components/exact"
import { InjectionFlag } from "@/components/injection-flag"
import {
  FilterPills,
  LinkRow,
  LoadingRows,
  RowLink,
} from "@/components/list-parts"
import { Note, Said } from "@/components/replies/parts"
import { usePrepared } from "@/components/replies/use-conversation"
import type { Replies } from "@/components/replies/use-replies"
import { FlowLine, ThingRow, ThingRows } from "@/components/things/marks"
import { useSecondPressOver, useStillFirst } from "@/hooks/use-second-press"
import { tapEffect } from "@/lib/approval/sign"
import { enrolUrl } from "@/lib/enrol"
import { recipients, type Held } from "@/lib/replies/approve"
import type { PreparedReply } from "@/lib/replies/core"
import { endText, isOpenEnded, markOf, type Phase } from "@/lib/replies/phase"
import {
  exact,
  gapsIn,
  isUnfinished,
  oneLine,
  plain,
} from "@/lib/replies/plain"
import { dayText, type Waiter } from "@/lib/replies/waiter"
import { thingHref } from "@/lib/things"
import { documentParams } from "@/lib/viewer-url"

const ACTION = "min-h-11 px-4"
const LINK = buttonVariants({ variant: "outline", className: ACTION })

/** What this device can sign with. */
export interface Signing {
  offline: boolean
  /** False only when the gate says this device has no passkey. */
  enrolled: boolean | undefined
}

/** The one button that approves, or for a device without a passkey the way to make one. */
export function ApproveButton({
  signing: { offline, enrolled },
  kind,
  strength,
  returnTo,
  disabled = false,
  ...props
}: Omit<React.ComponentProps<typeof ConfirmButton>, "title"> & {
  signing: Signing
  /** What it approves, which says what a tap does. */
  kind: string
  /** Where enrolling comes back to. */
  returnTo: string
}) {
  const id = React.useId()
  if (strength === "passkey" && enrolled === false)
    return (
      <Link
        href={enrolUrl(returnTo)}
        className={buttonVariants({ className: ACTION })}
      >
        Set up this device
      </Link>
    )
  return (
    <>
      <ConfirmButton
        className={ACTION}
        strength={strength}
        disabled={disabled || offline}
        title={offline ? "Unavailable offline" : undefined}
        aria-describedby={strength === "tap" ? id : undefined}
        {...props}
      />
      {strength === "tap" ? (
        <span id={id} className="text-sm text-muted-foreground">
          {tapEffect([kind])}
        </span>
      ) : null}
    </>
  )
}

const returnTo = ({ doc }: Waiter) => thingHref("replies", { doc })

/** Who it goes to, always the address and not only a name. */
function To({ children }: { children: string }) {
  return (
    <p className="text-sm [overflow-wrap:anywhere]">
      <span className="text-muted-foreground">To </span>
      <bdi>{children}</bdi>
    </p>
  )
}

const FAILURES: Readonly<
  Record<NonNullable<PreparedReply["failure"]>["reason"], string>
> = {
  no_reply_address: "The message names no address to answer.",
  cut_short: "eido stopped before its reply was finished.",
  refused_by_checks: "What eido wrote did not pass the checks.",
  model_error: "eido's model could not run.",
}

/** Why there is no prepared text, in one line. */
function preparedNote(read: PreparedReply): string | null {
  if (read.state === "preparing") return "eido is still writing one for you."
  if (read.failure === null) return null
  const { reason, willRetry } = read.failure
  return `${FAILURES[reason]}${willRetry ? " It will try again." : ""}`
}

const COPY_ONLY = {
  group: "This is a group. Copy the text and send it yourself.",
  service: "eido cannot send here. Copy the text and send it yourself.",
} as const

function CopyButton({ text, disabled }: { text: string; disabled: boolean }) {
  const [said, setSaid] = React.useState<string | null>(null)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setSaid("Copied.")
    } catch {
      setSaid("Couldn't copy. Select the text instead.")
    }
  }
  return (
    <>
      <Button
        className={ACTION}
        disabled={disabled}
        onClick={() => void copy()}
      >
        Copy
      </Button>
      {said === null ? null : <Note>{said}</Note>}
    </>
  )
}

/** The prepared text, editable, with what can be done with it. */
function WriteReply({
  waiter,
  replies,
  phase,
  prepared,
  signing,
  full,
  from,
  namesFrom,
  cameUp,
  done,
}: {
  waiter: Waiter
  replies: Replies
  phase: Extract<Phase, { step: "write" | "working" }>
  prepared: PreparedReply | null
  signing: Signing
  full: boolean
  from: string | null
  namesFrom: boolean
  cameUp: boolean
  done: React.ReactNode
}) {
  const box = React.useRef<HTMLTextAreaElement>(null)
  const preparation: CoreApiReplyPreparation | null =
    prepared?.preparation ?? null
  const options = preparation?.options ?? []
  const { choice, edits } = replies.writtenOf(waiter)
  // A model wrote it, and a text box cannot show what is invisible: that never gets in.
  const text = edits[choice] ?? plain(options[choice]?.body ?? "")
  const to = preparation?.to ?? waiter.address
  const copyOnly = preparation?.copyOnly ?? waiter.copyOnly
  const sends = waiter.channel === "mail" ? "email.reply" : "messages.send"
  const working = phase.step === "working"
  const gaps = gapsIn(text)
  const notReady = working || isUnfinished(text)
  const note = prepared === null ? null : preparedNote(prepared)
  // Not the text in the box: that changes only by the owner's own hand.
  const pressable = useSecondPressOver(
    JSON.stringify([to, from, options.map(({ body }) => body)]),
    cameUp
  )
  // eido can be asked for a draft again only where it could write one.
  const canDraft =
    waiter.channel === "mail" &&
    preparation === null &&
    prepared?.state === "failed" &&
    prepared.failure?.reason !== "no_reply_address"

  return (
    <>
      {preparation?.injectionSuspected === true ? (
        <InjectionFlag injectionSuspected />
      ) : null}
      {options.length > 1 ? (
        <FilterPills
          label="Prepared replies"
          value={String(choice)}
          options={options.map(({ outcome }, index) => ({
            value: String(index),
            label: oneLine(outcome, `Reply ${String(index + 1)}`),
          }))}
          onChange={(value) => replies.choose(waiter, Number(value))}
        />
      ) : null}
      {copyOnly !== null ? (
        <Note>{COPY_ONLY[copyOnly]}</Note>
      ) : to === null ? (
        <Note alert>This message names no address to answer.</Note>
      ) : (
        <To>{exact(to)}</To>
      )}
      {copyOnly !== null || from === null || !namesFrom ? null : (
        <p className="text-sm [overflow-wrap:anywhere]">
          <span className="text-muted-foreground">From </span>
          <Exact>{from}</Exact>
        </p>
      )}
      <Textarea
        ref={box}
        aria-label={`Reply to ${waiter.who}`}
        placeholder="Write a reply"
        className="min-h-24"
        value={text}
        readOnly={working}
        onChange={(event) => replies.edit(waiter, event.target.value)}
      />
      <UnseenNote text={text} />
      {gaps.length === 0 ? null : (
        <div
          role="group"
          aria-label="Fill in first"
          className="flex flex-wrap items-center gap-1.5 text-sm"
        >
          <span className="text-muted-foreground">Fill in first</span>
          {gaps.map((gap) => (
            <Button
              key={gap.start}
              variant="outline"
              className="min-h-11 rounded-full px-4 whitespace-normal"
              onClick={() => {
                box.current?.focus()
                box.current?.setSelectionRange(gap.start, gap.end)
              }}
            >
              {gap.label}
            </Button>
          ))}
        </div>
      )}
      {preparation?.outOfDate === true ? (
        <Note>A newer message came after this was written.</Note>
      ) : null}
      {note === null ? null : <Note>{note}</Note>}
      {working ? <Note>{phase.label}</Note> : null}
      {phase.step === "write" && phase.note !== null ? (
        <Note alert>{phase.note}</Note>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {copyOnly !== null ? (
          <CopyButton key={text} text={text} disabled={notReady} />
        ) : (
          <ApproveButton
            action="Send"
            kind={sends}
            strength={confirmFor(
              sends,
              preparation?.injectionSuspected === true
            )}
            signing={signing}
            returnTo={returnTo(waiter)}
            disabled={notReady || to === null || !pressable}
            onConfirm={() => {
              if (to !== null) replies.send(waiter, to, text, from)
            }}
          />
        )}
        {full && waiter.channel === "mail" ? (
          <Button
            variant="outline"
            className={ACTION}
            disabled={notReady || to === null || signing.offline || !pressable}
            onClick={() => replies.save(waiter, text)}
          >
            Save as draft
          </Button>
        ) : null}
        {canDraft && text === "" ? (
          <Button
            variant="outline"
            className={ACTION}
            disabled={working || signing.offline}
            onClick={() => replies.save(waiter)}
          >
            Let eido draft it
          </Button>
        ) : null}
        {done}
      </div>
    </>
  )
}

/** A reply the gate holds, exactly as a signature would cover it. */
function HeldReply({
  waiter,
  held,
  note,
  signing,
  cameUp,
  onApprove,
  onDiscard,
}: {
  waiter: Waiter
  held: Held
  note: React.ReactNode
  signing: Signing
  cameUp: boolean
  /** Both absent while one of them is on its way. */
  onApprove?: () => void
  onDiscard?: () => void
}) {
  const { message, injection } = held
  const pressable = useSecondPressOver(JSON.stringify(held), cameUp)
  return (
    <Folds>
      <InjectionFlag injection={injection} />
      <To>{recipients(message)}</To>
      {message.subject === null ? null : (
        <p className="text-sm [overflow-wrap:anywhere]">
          <span className="text-muted-foreground">Subject </span>
          <bdi>{exact(message.subject)}</bdi>
        </p>
      )}
      <p className="rounded-xl bg-muted/50 px-3.5 py-3 [overflow-wrap:anywhere] whitespace-pre-wrap">
        <bdi>{exact(message.text)}</bdi>
      </p>
      <PayloadFields fields={message.rest ?? []} />
      {note === null ? (
        <Note>
          {message.kind === "email.draft"
            ? "Not saved yet: it waits for you."
            : "Not sent yet: it waits for you."}
        </Note>
      ) : (
        note
      )}
      <NotShown />
      <div className="flex flex-wrap items-center gap-2">
        <ApproveButton
          action={message.kind === "email.draft" ? "Save as draft" : "Send"}
          kind={message.kind}
          strength={held.strength}
          signing={signing}
          returnTo={returnTo(waiter)}
          disabled={onApprove === undefined || !pressable}
          onConfirm={onApprove}
        />
        <Button
          variant="outline"
          className={ACTION}
          disabled={signing.offline || onDiscard === undefined}
          onClick={onDiscard}
        >
          Discard
        </Button>
      </div>
    </Folds>
  )
}

/** Reads what the gate holds, once this is on screen. */
function ReadHeld({ onRead }: { onRead: () => void }) {
  const read = React.useEffectEvent(onRead)
  React.useEffect(() => read(), [])
  return <LoadingRows label="Reading the reply…" rows={2} />
}

function Outcome({
  waiter,
  replies,
  phase,
}: {
  waiter: Waiter
  replies: Replies
  phase: Extract<Phase, { step: "done" }>
}) {
  const { end, intentId } = phase
  const stopped = end === "refused" || end === "failed"
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <Note alert={stopped || end === "unknown"}>{endText(phase)}</Note>
      {stopped ? (
        <Button
          variant="outline"
          className={ACTION}
          onClick={() => replies.again(waiter, intentId)}
        >
          Write it again
        </Button>
      ) : null}
      {end === "sent" || (isOpenEnded(end) && end !== "unknown") ? null : (
        <Link href={thingHref("done", { intent: intentId })} className={LINK}>
          {end === "saved" ? "See the draft" : "See what happened"}
        </Link>
      )}
    </div>
  )
}

/** What the conversation comes down to, and what they want, in eido's words. */
function Gist({ preparation }: { preparation: CoreApiReplyPreparation }) {
  const { summary, ask, deadline } = preparation
  return (
    <div className="flex flex-col gap-1.5 text-muted-foreground">
      <p>
        <Said>{summary.join(" ")}</Said>
      </p>
      {ask === null && deadline === null ? null : (
        <p>
          <span className="text-foreground">Wants </span>
          <Said>
            {[ask?.text, deadline?.text]
              .filter((part) => part !== undefined)
              .join(", ")}
          </Said>
        </p>
      )}
    </div>
  )
}

type RelatedItem = CoreApiReplyPreparation["related"][number]

function relatedReason({ reason, detail }: RelatedItem): string {
  switch (reason) {
    case "same_reference":
      return `same reference, ${oneLine(detail, "unnamed")}`
    case "same_subject":
      return "same subject"
    case "same_person":
      return "same person"
    case "search_match":
      return `mentions ${oneLine(detail, "the same words")}`
  }
}

/** Other mail and files about this, each with why it is here. */
function Related({
  related,
  now,
}: {
  related: readonly RelatedItem[]
  now: Date
}) {
  const id = React.useId()
  if (related.length === 0) return null
  return (
    <section aria-labelledby={id} className="flex flex-col">
      <h3 id={id} className="pt-2 font-medium">
        Related
      </h3>
      <ThingRows aria-labelledby={id}>
        {related.map((item) => (
          <LinkRow key={item.documentId}>
            <ThingRow
              title={
                <RowLink
                  href={thingHref("document", documentParams(item.documentId))}
                >
                  <bdi>{oneLine(item.title, "Untitled")}</bdi>
                </RowLink>
              }
              detail={
                <bdi>
                  {[
                    relatedReason(item),
                    ...(item.date === null ? [] : [dayText(item.date, now)]),
                  ].join(", ")}
                </bdi>
              }
            />
          </LinkRow>
        ))}
      </ThingRows>
    </section>
  )
}

/** One reply, from the prepared text to what the gate says became of it. */
export function ReplyBox({
  waiter,
  replies,
  signing,
  full,
  from,
  namesFrom,
  cameUp,
  done,
  now,
  children,
}: {
  waiter: Waiter
  replies: Replies
  signing: Signing
  full: boolean
  /** The account the answer goes out from, when it is known. */
  from: string | null
  /** The owner has more than one, so it is said. */
  namesFrom: boolean
  /** The conversation opened by itself. */
  cameUp: boolean
  /** The button that closes this without an answer. */
  done: React.ReactNode
  now: Date
  /** The conversation, between the line and the reply. */
  children: React.ReactNode
}) {
  const [prepared, retry] = usePrepared(waiter)
  const preparation =
    full && prepared.status === "ready" ? prepared.value.preparation : null
  const phase = replies.phaseOf(waiter)
  /** False for a reply that had gone before this opened. */
  const [waited] = React.useState(() => markOf(phase) === "waits")
  // Once a press changed what stands here, whatever comes after it came up by itself too.
  const step =
    phase.step !== "working" ? phase.step : phase.held ? "held" : "write"
  const opened = useStillFirst(
    prepared.status === "loading" ? undefined : `${step} ${prepared.status}`
  )
  const comesUp = cameUp || !opened
  const reply = React.useRef<HTMLDivElement>(null)
  const before = React.useRef(phase.step)
  React.useEffect(() => {
    // The button that was pressed is gone, so the keyboard goes on from what took its place.
    if (
      before.current === "working" &&
      phase.step !== "working" &&
      (document.activeElement === null ||
        document.activeElement === document.body)
    )
      reply.current?.focus()
    before.current = phase.step
  }, [phase.step])

  return (
    <>
      {/* In a card the row over it says to whom, so the line only says what became of it. */}
      {full || phase.step === "done" ? (
        <FlowLine
          from="You"
          to={waiter.who}
          mark={markOf(phase)}
          waited={waited}
        />
      ) : null}
      {preparation === null ? null : <Gist preparation={preparation} />}
      {children}
      <div
        ref={reply}
        tabIndex={-1}
        role="group"
        aria-label="Your reply"
        className="flex flex-col gap-3 outline-none"
      >
        {phase.step === "working" && phase.held !== null ? (
          <HeldReply
            waiter={waiter}
            held={phase.held}
            note={<Note>{phase.label}</Note>}
            signing={signing}
            cameUp={comesUp}
          />
        ) : phase.step === "write" || phase.step === "working" ? (
          prepared.status === "loading" ? (
            <LoadingRows label="Loading the prepared reply…" rows={2} />
          ) : (
            <>
              {prepared.status === "failed" ? (
                <ReadProblem
                  text="Couldn't load the prepared reply."
                  onRetry={retry}
                />
              ) : null}
              <WriteReply
                waiter={waiter}
                replies={replies}
                phase={phase}
                prepared={prepared.status === "ready" ? prepared.value : null}
                signing={signing}
                full={full}
                from={from}
                namesFrom={namesFrom}
                cameUp={comesUp}
                done={done}
              />
            </>
          )
        ) : phase.step === "held" ? (
          phase.held === null ? (
            <ReadHeld
              key={phase.intentId}
              onRead={() => replies.read(waiter, phase)}
            />
          ) : (
            <HeldReply
              waiter={waiter}
              held={phase.held}
              note={
                phase.note === null ? null : <Note alert>{phase.note}</Note>
              }
              signing={signing}
              cameUp={comesUp}
              onApprove={() => {
                if (phase.held !== null)
                  replies.approve(waiter, phase.intentId, phase.held)
              }}
              onDiscard={() => replies.discard(waiter, phase)}
            />
          )
        ) : phase.step === "unread" ? (
          <>
            <Note alert>{phase.note}</Note>
            <div className="flex flex-wrap gap-2">
              <Button
                className={ACTION}
                disabled={signing.offline}
                onClick={() => replies.read(waiter, phase)}
              >
                Check again
              </Button>
              <Button
                variant="outline"
                className={ACTION}
                disabled={signing.offline}
                onClick={() => replies.discard(waiter, phase)}
              >
                Discard
              </Button>
            </div>
          </>
        ) : (
          <Outcome waiter={waiter} replies={replies} phase={phase} />
        )}
      </div>
      {preparation === null ? null : (
        <Related related={preparation.related} now={now} />
      )}
    </>
  )
}
