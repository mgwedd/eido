"use client"

import * as React from "react"
import Link from "next/link"
import { ArrowLeft } from "lucide-react"
import { Button } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import type {
  CoreApiMailList,
  CoreApiMailRow,
  CoreApiReplyPreparation,
} from "@eido/schemas"
import { InjectionFlag } from "@/components/injection-flag"
import {
  ACTION,
  CardLabel,
  FailedLine,
  MailCard,
  unlockAgain,
  WarnBadge,
  type Signing,
} from "@/components/mail-parts"
import { ReplyComposer } from "@/components/mail-reply"
import { MailSignals } from "@/components/mail-signals"
import { ThreadMessages, useThread } from "@/components/mail-thread"
import {
  changeFailure,
  loadPrepared,
  moveObligations,
  type MailFailure,
  type PreparedReply,
} from "@/lib/mail/api"
import {
  byDay,
  countOf,
  dueLabel,
  preparationFailure,
  relatedReason,
  relatedTitle,
  senderName,
} from "@/lib/mail/labels"
import { itemDoc, type OpenItem } from "@/lib/mail/open-item"
import { buildViewerUrl } from "@/lib/viewer-url"

const PREPARING_POLL_MS = 15_000

interface PaneProps {
  signing: Signing
  accounts: CoreApiMailList["accounts"]
  /** The page's address, for the document viewer's Back. */
  from: string
  now: Date
  /** Something this pane did changed the list. */
  onChanged: () => void
}

function Title({ children }: { children: React.ReactNode }) {
  return (
    <h1
      id="mail-title"
      tabIndex={-1}
      className="text-xl leading-tight font-bold break-words outline-none"
    >
      {children}
    </h1>
  )
}

const rowTitle = (row: CoreApiMailRow) =>
  row.kind === "text" ? senderName(row.sender) : (row.subject ?? "No subject")

type Closing =
  | { status: "open"; failure: MailFailure | null }
  | { status: "moving" }
  | { status: "closed"; ids: number[]; failure: MailFailure | null }

/** Closes obligations, and reopens the ones it closed. */
function useClosing(
  ids: readonly number[],
  action: "done" | "resolve",
  onChanged: () => void
) {
  const [closing, setClosing] = React.useState<Closing>({
    status: "open",
    failure: null,
  })
  const busy = React.useRef(false)
  // Closed by a click that then stopped part way: the click that finishes it can undo them too.
  const partial = React.useRef<number[]>([])

  async function move(run: () => Promise<Closing | null>) {
    if (busy.current) return
    busy.current = true
    setClosing({ status: "moving" })
    const next = await run()
    busy.current = false
    if (next === null) return unlockAgain()
    setClosing(next)
    onChanged()
  }

  const close = () =>
    void move(async () => {
      const { changed, failure } = await moveObligations(ids, action)
      if (failure === "unauthenticated") return null
      partial.current.push(...changed)
      if (failure !== null) return { status: "open", failure }
      return {
        status: "closed",
        ids: partial.current.splice(0),
        failure: null,
      }
    })

  const undo = (closed: readonly number[]) =>
    void move(async () => {
      const { changed, failure } = await moveObligations(closed, "reopen")
      if (failure === "unauthenticated") return null
      return failure === null
        ? { status: "open", failure: null }
        : {
            status: "closed",
            ids: closed.filter((id) => !changed.includes(id)),
            failure,
          }
    })

  return { closing, close, undo }
}

function ClosedLine({
  text,
  closed,
  offline,
  onUndo,
}: {
  text: string
  closed: Extract<Closing, { status: "closed" }>
  offline: boolean
  onUndo: (ids: readonly number[]) => void
}) {
  return (
    <MailCard>
      <div className="flex flex-wrap items-center gap-3">
        <p role="status" className="text-sm">
          {text}
        </p>
        {closed.ids.length === 0 ? null : (
          <Button
            variant="outline"
            className={ACTION}
            disabled={offline}
            onClick={() => onUndo(closed.ids)}
          >
            Undo
          </Button>
        )}
      </div>
      {closed.failure === null ? null : (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {changeFailure(closed.failure)}
        </p>
      )}
    </MailCard>
  )
}

type Prepared =
  | { status: "loading" }
  | { status: "ready"; reply: PreparedReply }
  | { status: "failed"; reason: MailFailure }

/** What core prepared for an owed reply, read again while it is still being made. */
function usePrepared(
  obligationId: number,
  onReady: () => void
): [Prepared, () => void] {
  const [attempt, setAttempt] = React.useState(0)
  const [prepared, setPrepared] = React.useState<Prepared>({
    status: "loading",
  })
  const waited = React.useRef(false)
  const announce = React.useEffectEvent(onReady)

  React.useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    void loadPrepared(obligationId, controller.signal).then((answer) => {
      if (controller.signal.aborted) return
      if (!answer.ok) {
        if (answer.reason === "unauthenticated") return unlockAgain()
        return setPrepared({ status: "failed", reason: answer.reason })
      }
      setPrepared({ status: "ready", reply: answer.value })
      if (answer.value.state === "preparing") {
        waited.current = true
        timer = window.setTimeout(
          () => setAttempt((n) => n + 1),
          PREPARING_POLL_MS
        )
      } else if (waited.current) {
        waited.current = false
        announce()
      }
    })
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [obligationId, attempt])

  return [
    prepared,
    () => {
      setPrepared({ status: "loading" })
      setAttempt((n) => n + 1)
    },
  ]
}

function SummaryCard({
  preparation,
  deadline,
  now,
}: {
  preparation: CoreApiReplyPreparation
  deadline: string | null
  now: Date
}) {
  const due =
    deadline === null
      ? (preparation.deadline?.text ?? null)
      : byDay(deadline, now)
  if (
    preparation.summary.length === 0 &&
    preparation.ask === null &&
    due === null
  )
    return null
  return (
    <MailCard className="gap-3 text-sm">
      {preparation.summary.length === 0 ? null : (
        <div>
          <CardLabel>Summary</CardLabel>
          <p className="break-words">{preparation.summary.join(" ")}</p>
        </div>
      )}
      {preparation.ask === null && due === null ? null : (
        <div>
          <CardLabel>Wants from you</CardLabel>
          <p className="break-words">
            {preparation.ask === null ? null : <>{preparation.ask.text} </>}
            {due === null ? null : <WarnBadge>{due}</WarnBadge>}
          </p>
        </div>
      )}
    </MailCard>
  )
}

function RelatedCard({
  related,
  from,
  now,
}: {
  related: CoreApiReplyPreparation["related"]
  from: string
  now: Date
}) {
  if (related.length === 0) return null
  return (
    <MailCard>
      <CardLabel>Related</CardLabel>
      <ul className="divide-y border-t text-sm">
        {related.map((item) => (
          <li
            key={item.documentId}
            className="flex min-h-11 items-center justify-between gap-3 py-1.5 max-md:flex-wrap max-md:justify-start max-md:gap-x-2 md:min-h-0"
          >
            <Link
              href={buildViewerUrl(item.documentId, null, from)}
              className="min-w-0 break-words underline-offset-4 hover:underline"
            >
              {relatedTitle(item, now)}
            </Link>
            <span className="text-[12.5px] break-words text-muted-foreground md:max-w-[45%] md:text-right">
              {relatedReason(item)}
            </span>
          </li>
        ))}
      </ul>
    </MailCard>
  )
}

function ReplyPane({
  reply,
  signing,
  accounts,
  from,
  now,
  onChanged,
}: PaneProps & { reply: CoreApiMailList["needsReply"][number] }) {
  const { row } = reply
  const [prepared, retry] = usePrepared(reply.obligationId, onChanged)
  const [asked, setAsked] = React.useState(false)
  const { closing, close, undo } = useClosing(
    reply.obligationIds,
    "resolve",
    onChanged
  )
  const preparation =
    prepared.status === "ready" ? prepared.reply.preparation : null
  // With no drafts to show, the messages themselves are what there is to read.
  const bare = prepared.status !== "loading" && preparation === null
  const showThread = asked || bare
  const [thread, retryThread] = useThread(showThread ? row.documentId : null)
  const account = accounts.find((entry) => entry.id === row.account)
  const messages = (
    <ThreadMessages state={thread} retry={retryThread} from={from} now={now} />
  )

  return (
    <>
      <Title>{rowTitle(row)}</Title>
      <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[12.5px] text-muted-foreground">
        {row.kind === "text" ? "Text messages" : senderName(row.sender)}
        <span aria-hidden>·</span>
        <button
          type="button"
          aria-expanded={showThread}
          disabled={bare}
          onClick={() => setAsked(!asked)}
          className="relative rounded-sm underline-offset-4 outline-none after:absolute after:-inset-x-1 after:-inset-y-3 focus-visible:ring-2 focus-visible:ring-ring enabled:underline enabled:decoration-muted-foreground/50 enabled:hover:text-foreground"
        >
          {countOf(row.messages, "message")}
        </button>
        {account === undefined ? null : (
          <>
            <span aria-hidden>·</span>
            <span className="break-all">replying from {account.label}</span>
          </>
        )}
      </p>
      <div className="mt-2 flex flex-wrap gap-2 empty:hidden">
        {row.kind === "mail" && !showThread ? (
          <MailSignals sha256={row.documentId} />
        ) : null}
        {preparation?.injectionSuspected === true ? (
          <InjectionFlag injectionSuspected />
        ) : null}
      </div>

      {asked && !bare ? messages : null}
      {prepared.status === "loading" ? (
        <div aria-busy="true" className="mt-3.5 flex flex-col gap-3.5">
          <p role="status" className="sr-only">
            Loading the reply…
          </p>
          <Skeleton className="h-28 w-full rounded-xl" />
          <Skeleton className="h-56 w-full rounded-xl" />
        </div>
      ) : null}
      {prepared.status === "failed" ? (
        <div className="mt-3.5">
          <FailedLine onRetry={retry}>
            {prepared.reason === "unreachable"
              ? "Can't reach Eido. The drafts did not load."
              : "Could not load the drafts."}
          </FailedLine>
        </div>
      ) : null}

      {preparation === null ? null : (
        <>
          <SummaryCard
            preparation={preparation}
            deadline={reply.deadline}
            now={now}
          />
          <RelatedCard related={preparation.related} from={from} now={now} />
          {preparation.outOfDate ? (
            <p role="status" className="mt-3.5 text-sm text-status-warn">
              A newer message came after these drafts were written.
            </p>
          ) : null}
        </>
      )}

      {closing.status === "closed" ? (
        <ClosedLine
          text="Marked as no reply needed."
          closed={closing}
          offline={signing.offline}
          onUndo={undo}
        />
      ) : preparation !== null ? (
        <ReplyComposer
          item={reply}
          preparation={preparation}
          signing={signing}
          closing={closing.status === "moving"}
          onClose={close}
          onChanged={onChanged}
        />
      ) : prepared.status === "loading" ? null : (
        <div className="mt-3.5 flex flex-wrap items-center gap-3">
          {prepared.status === "ready" ? (
            <p
              role={prepared.reply.state === "failed" ? "alert" : "status"}
              className="text-sm text-muted-foreground"
            >
              {prepared.reply.state === "preparing"
                ? "Preparing drafts…"
                : preparationFailure(prepared.reply.failure)}
            </p>
          ) : null}
          <Button
            variant="outline"
            className={ACTION}
            disabled={closing.status === "moving" || signing.offline}
            onClick={close}
          >
            No reply needed
          </Button>
        </div>
      )}
      {closing.status === "open" && closing.failure !== null ? (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {changeFailure(closing.failure)}
        </p>
      ) : null}

      {bare ? messages : null}
    </>
  )
}

function DeadlineBar({
  deadline,
  signing,
  now,
  onChanged,
}: Pick<PaneProps, "signing" | "now" | "onChanged"> & {
  deadline: CoreApiMailList["deadlines"][number]
}) {
  const { closing, close, undo } = useClosing(
    [deadline.obligationId],
    "done",
    onChanged
  )
  if (closing.status === "closed")
    return (
      <ClosedLine
        text="Marked as done."
        closed={closing}
        offline={signing.offline}
        onUndo={undo}
      />
    )
  return (
    <MailCard>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 text-sm break-words">
          {deadline.action}{" "}
          <WarnBadge>{dueLabel(deadline.dueAt, now)}</WarnBadge>
        </p>
        <Button
          className={ACTION}
          disabled={closing.status === "moving" || signing.offline}
          onClick={close}
        >
          Done
        </Button>
      </div>
      {closing.status === "open" && closing.failure !== null ? (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {changeFailure(closing.failure)}
        </p>
      ) : null}
    </MailCard>
  )
}

/** A thread with nothing prepared for it: its messages, under the deadline when it has one. */
function ThreadPane({
  item,
  ...pane
}: PaneProps & { item: Exclude<OpenItem, { group: "reply" }> }) {
  const [state, retry] = useThread(itemDoc(item))
  const thread = state.status === "ready" ? state.thread : null
  const listed =
    item.group === "deadline"
      ? item.deadline.row
      : item.group === "row"
        ? item.row
        : null
  const title =
    listed !== null
      ? rowTitle(listed)
      : item.group === "sender"
        ? item.sender.kind === "text"
          ? senderName(item.sender)
          : (item.sender.newest.subject ?? "No subject")
        : thread?.kind === "text"
          ? "Text messages"
          : (thread?.subject ?? (thread === null ? "Mail" : "No subject"))
  const account = pane.accounts.find((entry) => entry.id === thread?.account)

  return (
    <>
      <Title>{title}</Title>
      {thread === null ? null : (
        <p className="mt-1 text-[12.5px] break-words text-muted-foreground">
          {countOf(thread.total, "message")}
          {account === undefined ? null : ` · ${account.label}`}
        </p>
      )}
      {item.group === "deadline" ? (
        <DeadlineBar
          deadline={item.deadline}
          signing={pane.signing}
          now={pane.now}
          onChanged={pane.onChanged}
        />
      ) : null}
      <ThreadMessages
        state={state}
        retry={retry}
        from={pane.from}
        now={pane.now}
      />
    </>
  )
}

/** The open item. Give it `itemKey(item)` as key, so its state belongs to one item. */
export function MailDetail({
  item,
  onBack,
  ...pane
}: PaneProps & {
  item: OpenItem
  /** Back to the list, where the list is not beside this pane. */
  onBack: () => void
}) {
  return (
    <div className="max-w-[820px] px-4 py-4 md:px-8 md:py-6">
      <Button
        variant="ghost"
        className="mb-2 -ml-3 min-h-11 lg:hidden"
        onClick={onBack}
      >
        <ArrowLeft aria-hidden />
        Mail
      </Button>
      {item.group === "reply" ? (
        <ReplyPane reply={item.reply} {...pane} />
      ) : (
        <ThreadPane item={item} {...pane} />
      )}
    </div>
  )
}
