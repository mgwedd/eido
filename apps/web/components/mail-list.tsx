"use client"

import * as React from "react"
import Link from "next/link"
import { ChevronRight } from "lucide-react"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { cn } from "@eido/ui/lib/utils"
import type {
  CoreApiMailList,
  CoreApiMailRow,
  CoreApiMailSender,
} from "@eido/schemas"
import { unlockAgain, WarnBadge, type Signing } from "@/components/mail-parts"
import { enrolUrl } from "@/lib/enrol"
import {
  changeFailure,
  markSender,
  proposeArchive,
  type MailFailure,
} from "@/lib/mail/api"
import { approvalFailure, approveArchive } from "@/lib/mail/approve"
import { archiveCount, archiveEnd, archiveLabel } from "@/lib/mail/archive"
import {
  answerBy,
  countOf,
  dueLabel,
  messageDay,
  isUnnamed,
  senderName,
  waitingAge,
} from "@/lib/mail/labels"
import type { OpenItem } from "@/lib/mail/open-item"
import { rejectIntent } from "@/lib/queue/api"

type OwedReply = CoreApiMailList["needsReply"][number]

interface ListProps {
  list: CoreApiMailList
  /** The document of the open item, marked in the list. */
  openDoc: string | null
  /** The open item is on screen only beside the list, because the address names none. */
  implicit: boolean
  signing: Signing
  now: Date
  onOpen: (item: OpenItem) => void
  onChanged: () => void
}

function GroupHeading({ title, count }: { title: string; count: string }) {
  return (
    <h2 className="flex justify-between gap-3 px-5 pt-3.5 pb-1.5 text-xs font-semibold text-muted-foreground">
      <span>{title}</span>
      <span>{count}</span>
    </h2>
  )
}

/** The words for a row's chip: the live reply first, then where its drafts are. */
function draftsLabel(reply: OwedReply): string {
  switch (reply.live?.state) {
    case "proposed":
    case "pending":
      return "Waiting for approval"
    case "executed":
      return reply.live.kind === "email.draft" ? "Saved as draft" : "Sent"
    case "approved":
      return "Approved"
    default:
  }
  if (reply.preparation === "preparing") return "Preparing drafts"
  if (reply.preparation === "failed") return "No drafts"
  if (reply.outOfDate) return "Drafts out of date"
  return `${countOf(reply.drafts, "draft")} ready`
}

function OpenRow({
  row,
  age,
  open,
  implicit,
  line,
  chips,
  onOpen,
}: {
  row: CoreApiMailRow
  age: string
  open: boolean
  implicit: boolean
  line?: string
  chips?: React.ReactNode
  onOpen: () => void
}) {
  return (
    <li className="border-t border-border/60">
      <button
        type="button"
        data-mail-row={row.documentId}
        aria-current={open ? "true" : undefined}
        onClick={onOpen}
        className={cn(
          "block w-full px-5 py-2.5 text-left text-sm outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          open && (implicit ? "lg:bg-muted/60" : "bg-muted/60")
        )}
      >
        <span className="flex items-baseline justify-between gap-3">
          <span
            className={cn(
              "min-w-0 truncate font-semibold",
              row.unread === true &&
                "before:mr-1.5 before:inline-block before:size-2 before:rounded-full before:bg-primary before:content-['']"
            )}
          >
            {senderName(row.sender)}
            {row.unread === true ? (
              <span className="sr-only"> (unread)</span>
            ) : null}
          </span>
          <span className="shrink-0 text-[12.5px] text-muted-foreground">
            {age}
          </span>
        </span>
        <span className="mt-px line-clamp-2 break-words">
          {line ?? row.subject ?? "No subject"}
        </span>
        {chips === undefined ? null : (
          <span className="mt-1 flex flex-wrap gap-1">{chips}</span>
        )}
      </button>
    </li>
  )
}

type Archiving =
  | { step: "idle"; note: string | null }
  | { step: "working" }
  /** The gate holds this archive, for `count` messages, and nothing is signed. */
  | { step: "waiting"; intentId: string; count: number; note: string }
  | { step: "done"; text: string; ok: boolean }

const NOTHING_ARCHIVED = "Nothing was archived."
const UNDECIDED = "This was already decided. Activity has the result."

function useArchive(sender: CoreApiMailSender, onChanged: () => void) {
  const [state, setState] = React.useState<Archiving>({
    step: "idle",
    note: null,
  })
  const busy = React.useRef(false)

  async function run(action: () => Promise<void>) {
    if (busy.current) return
    busy.current = true
    setState({ step: "working" })
    try {
      await action()
    } finally {
      busy.current = false
    }
  }

  async function sign(intentId: string, count: number) {
    const outcome = await approveArchive(intentId, count)
    if (outcome.status === "approved") {
      setState({
        step: "done",
        text: archiveEnd(outcome.execution, count),
        ok: outcome.execution === "executed",
      })
      onChanged()
    } else if (outcome.status === "different") {
      setState({
        step: "waiting",
        intentId,
        count: outcome.count,
        note: `Nothing was signed: this archives ${countOf(outcome.count, "message")}, not ${count}.`,
      })
    } else if (outcome.code === "unauthenticated") {
      unlockAgain()
    } else if (outcome.code === "already_decided") {
      setState({ step: "done", text: UNDECIDED, ok: false })
      onChanged()
    } else {
      setState({
        step: "waiting",
        intentId,
        count,
        note: approvalFailure(outcome.code, NOTHING_ARCHIVED),
      })
    }
  }

  const propose = () =>
    void run(async () => {
      const count = archiveCount(sender)
      const answer = await proposeArchive({ address: sender.address })
      const intent = answer.ok ? answer.value : answer.live
      if (intent === undefined) {
        const reason = answer.ok ? "unreadable" : answer.reason
        if (reason === "unauthenticated") return unlockAgain()
        return setState({ step: "idle", note: changeFailure(reason) })
      }
      switch (intent.state) {
        case "proposed":
        case "pending":
          return sign(intent.intentId, count)
        case "executed":
        case "approved":
          setState({
            step: "done",
            text: archiveEnd(
              intent.state === "executed" ? "executed" : undefined,
              answer.ok ? answer.value.covered : count
            ),
            ok: intent.state === "executed",
          })
          return onChanged()
        case "rejected":
        case "failed":
          setState({
            step: "idle",
            note: `The gate did not take this. ${NOTHING_ARCHIVED}`,
          })
      }
    })

  const approve = (intentId: string, count: number) =>
    void run(() => sign(intentId, count))

  const discard = (waiting: Extract<Archiving, { step: "waiting" }>) =>
    void run(async () => {
      const result = await rejectIntent(waiting.intentId)
      if (result.ok) return setState({ step: "idle", note: null })
      if (result.error.code === "unauthenticated") return unlockAgain()
      if (result.error.code === "already_decided") {
        setState({ step: "done", text: UNDECIDED, ok: false })
        return onChanged()
      }
      setState({ ...waiting, note: "It was not discarded. Try again." })
    })

  return { state, propose, approve, discard }
}

const ROW_ACTION =
  "relative h-auto rounded-sm p-0 text-[12.5px] font-normal text-muted-foreground after:absolute after:-inset-x-1 after:-inset-y-3 hover:text-foreground"

function SenderRow({
  sender,
  open,
  implicit,
  signing,
  onOpen,
  onChanged,
}: Pick<ListProps, "implicit" | "signing" | "onChanged"> & {
  sender: CoreApiMailSender
  open: boolean
  onOpen: () => void
}) {
  const { state, propose, approve, discard } = useArchive(sender, onChanged)
  const [failure, setFailure] = React.useState<MailFailure | null>(null)
  const [marking, setMarking] = React.useState(false)
  const name = senderName(sender)
  const canArchive = !sender.own && sender.archivable > 0

  async function mark() {
    if (marking) return
    setMarking(true)
    setFailure(null)
    const answer = await markSender({
      address: sender.address,
      notImportant: true,
    })
    if (!answer.ok && answer.reason === "unauthenticated") return unlockAgain()
    setMarking(false)
    if (answer.ok) onChanged()
    else setFailure(answer.reason)
  }

  const note =
    state.step === "idle" || state.step === "waiting" ? state.note : null

  return (
    <li
      className={cn(
        "border-t border-border/60",
        open && (implicit ? "lg:bg-muted/60" : "bg-muted/60")
      )}
    >
      <button
        type="button"
        data-mail-row={sender.newest.documentId}
        aria-current={open ? "true" : undefined}
        onClick={onOpen}
        className="flex w-full items-baseline justify-between gap-3 px-5 pt-2.5 pb-1 text-left text-sm outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="min-w-0 truncate font-semibold">{name}</span>
        <span className="shrink-0 text-[12.5px] text-muted-foreground">
          {countOf(sender.messages, "message")}
        </span>
      </button>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-5 pb-2.5 text-[12.5px] text-muted-foreground">
        {state.step === "working" ? (
          <span role="status">Archiving…</span>
        ) : state.step === "done" ? (
          <span role={state.ok ? "status" : "alert"}>{state.text}</span>
        ) : state.step === "waiting" ? (
          <>
            <Button
              variant="link"
              className={cn(ROW_ACTION, "text-foreground")}
              disabled={signing.offline}
              onClick={() => approve(state.intentId, state.count)}
            >
              Archive {state.count}
            </Button>
            <span aria-hidden>·</span>
            <Button
              variant="link"
              className={ROW_ACTION}
              disabled={signing.offline}
              onClick={() => discard(state)}
            >
              Discard
            </Button>
          </>
        ) : canArchive ? (
          signing.enrolled === false ? (
            <Link
              href={enrolUrl("/mail")}
              className="relative underline-offset-4 after:absolute after:-inset-x-1 after:-inset-y-3 hover:underline"
            >
              Enroll this device to archive
            </Link>
          ) : (
            <Button
              variant="link"
              className={ROW_ACTION}
              aria-label={`${archiveLabel(sender)}, ${name}`}
              disabled={signing.offline}
              onClick={propose}
            >
              {archiveLabel(sender)}
            </Button>
          )
        ) : null}
        {sender.own || isUnnamed(sender) || state.step !== "idle" ? null : (
          <>
            {canArchive ? <span aria-hidden>·</span> : null}
            <Button
              variant="link"
              className={ROW_ACTION}
              aria-label={`Not important, ${name}`}
              disabled={marking || signing.offline}
              onClick={() => void mark()}
            >
              Not important
            </Button>
          </>
        )}
        {note === null ? null : (
          <p role="alert" className="w-full text-status-warn">
            {note}
          </p>
        )}
        {failure === null ? null : (
          <p role="alert" className="w-full text-destructive">
            {changeFailure(failure)}
          </p>
        )}
      </div>
    </li>
  )
}

function NotImportantRow({
  sender,
  offline,
  onChanged,
  onOpen,
}: {
  sender: CoreApiMailSender
  offline: boolean
  onChanged: () => void
  onOpen: () => void
}) {
  const [state, setState] = React.useState<MailFailure | "moving" | null>(null)
  const name = senderName(sender)

  async function undo() {
    if (state === "moving") return
    setState("moving")
    const answer = await markSender({
      address: sender.address,
      notImportant: false,
    })
    if (!answer.ok && answer.reason === "unauthenticated") return unlockAgain()
    setState(answer.ok ? null : answer.reason)
    if (answer.ok) onChanged()
  }

  return (
    <li className="border-t border-border/60">
      <div className="flex items-center">
        <button
          type="button"
          data-mail-row={sender.newest.documentId}
          onClick={onOpen}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-5 text-left text-sm outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <span className="min-w-0 truncate font-semibold">{name}</span>
          <span className="shrink-0 text-[12.5px] text-muted-foreground">
            {countOf(sender.messages, "message")}
          </span>
        </button>
        <Button
          variant="ghost"
          size="sm"
          className="mr-3 min-h-11 md:min-h-8"
          aria-label={`Undo not important, ${name}`}
          disabled={offline || state === "moving"}
          onClick={() => void undo()}
        >
          Undo
        </Button>
      </div>
      {state === null || state === "moving" ? null : (
        <p role="alert" className="px-5 pb-2 text-[12.5px] text-destructive">
          {changeFailure(state)}
        </p>
      )}
    </li>
  )
}

/** The groups of the Mail page, each left out when it is empty. */
export function MailGroups({
  list,
  openDoc,
  implicit,
  signing,
  now,
  onOpen,
  onChanged,
}: ListProps) {
  const { needsReply, people, deadlines, others, totals, notImportant } = list
  const shared = { implicit }
  return (
    <div>
      {needsReply.length === 0 ? null : (
        <section>
          <GroupHeading
            title="Needs a reply"
            count={String(needsReply.length)}
          />
          <ul>
            {needsReply.map((reply) => (
              <OpenRow
                key={reply.obligationId}
                {...shared}
                row={reply.row}
                age={waitingAge(reply.row.date, now)}
                open={reply.row.documentId === openDoc}
                chips={
                  <>
                    {reply.deadline === null ? null : (
                      <WarnBadge>{answerBy(reply.deadline, now)}</WarnBadge>
                    )}
                    <Badge variant="secondary">{draftsLabel(reply)}</Badge>
                  </>
                }
                onOpen={() => onOpen({ group: "reply", reply })}
              />
            ))}
          </ul>
        </section>
      )}
      {people.length === 0 ? null : (
        <section>
          <GroupHeading title="From people" count={String(people.length)} />
          <ul>
            {people.map((row) => (
              <OpenRow
                key={row.documentId}
                {...shared}
                row={row}
                age={messageDay(row.date, now)}
                open={row.documentId === openDoc}
                onOpen={() => onOpen({ group: "row", row })}
              />
            ))}
          </ul>
        </section>
      )}
      {deadlines.length === 0 ? null : (
        <section>
          <GroupHeading
            title="Bills and deadlines"
            count={String(deadlines.length)}
          />
          <ul>
            {deadlines.map((deadline) => (
              <OpenRow
                key={deadline.obligationId}
                {...shared}
                row={deadline.row}
                age={messageDay(deadline.row.date, now)}
                line={deadline.action}
                open={deadline.row.documentId === openDoc}
                chips={<WarnBadge>{dueLabel(deadline.dueAt, now)}</WarnBadge>}
                onOpen={() => onOpen({ group: "deadline", deadline })}
              />
            ))}
          </ul>
        </section>
      )}
      {others.length === 0 ? null : (
        <section>
          <GroupHeading
            title="Everything else"
            count={`${totals.messages} from ${countOf(totals.senders, "sender")}`}
          />
          <ul>
            {others.map((sender) => (
              <SenderRow
                key={`${sender.own ? "own" : "from"}:${sender.address}`}
                {...shared}
                sender={sender}
                open={sender.newest.documentId === openDoc}
                signing={signing}
                onOpen={() => onOpen({ group: "sender", sender })}
                onChanged={onChanged}
              />
            ))}
          </ul>
        </section>
      )}
      {notImportant.length === 0 ? null : (
        <Collapsible className="border-t border-border/60">
          <CollapsibleTrigger className="group flex min-h-11 w-full items-center justify-between gap-3 px-5 text-xs font-semibold text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
            <span className="flex items-center gap-1">
              Not important
              <ChevronRight
                aria-hidden
                className="size-3.5 transition-transform group-data-panel-open:rotate-90"
              />
            </span>
            <span>{countOf(notImportant.length, "sender")}</span>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ul>
              {notImportant.map((sender) => (
                <NotImportantRow
                  key={`${sender.own ? "own" : "from"}:${sender.address}`}
                  sender={sender}
                  offline={signing.offline}
                  onChanged={onChanged}
                  onOpen={() => onOpen({ group: "sender", sender })}
                />
              ))}
            </ul>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  )
}
