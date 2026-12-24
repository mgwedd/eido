"use client"

import * as React from "react"
import Link from "next/link"
import { Paperclip } from "lucide-react"
import { Badge } from "@eido/ui/components/badge"
import { Skeleton } from "@eido/ui/components/skeleton"
import type { CoreApiMailThread } from "@eido/schemas"
import { FailedLine, MailCard, unlockAgain } from "@/components/mail-parts"
import { MailSignalsBody } from "@/components/mail-signals"
import { loadThread, type MailFailure } from "@/lib/mail/api"
import { messageTime } from "@/lib/mail/labels"
import { buildViewerUrl } from "@/lib/viewer-url"

export type ThreadState =
  | { status: "loading" }
  | { status: "ready"; thread: CoreApiMailThread }
  | { status: "failed"; reason: MailFailure }

const LOADING: ThreadState = { status: "loading" }

/** The thread a document belongs to, read when `doc` is set. */
export function useThread(doc: string | null): [ThreadState, () => void] {
  const [attempt, setAttempt] = React.useState(0)
  const [result, setResult] = React.useState<{
    key: string
    state: ThreadState
  } | null>(null)
  const key = `${doc ?? ""}:${String(attempt)}`
  React.useEffect(() => {
    if (doc === null) return
    const controller = new AbortController()
    void loadThread(doc, controller.signal).then((answer) => {
      if (controller.signal.aborted) return
      if (!answer.ok && answer.reason === "unauthenticated")
        return unlockAgain()
      setResult({
        key,
        state: answer.ok
          ? { status: "ready", thread: answer.value }
          : { status: "failed", reason: answer.reason },
      })
    })
    return () => controller.abort()
  }, [doc, key])
  return [
    result?.key === key ? result.state : LOADING,
    () => setAttempt((n) => n + 1),
  ]
}

type Message = CoreApiMailThread["messages"][number]
type Party = Message["to"][number]

const partyName = (party: Party) => party.name ?? party.address ?? "Unknown"

/** The name a message gives itself, with the address it came from beside it. */
function Sender({ message }: { message: Message }) {
  const { name, address } = message.sender
  if (message.fromOwner) return <span className="font-semibold">You</span>
  return (
    <span className="min-w-0 break-words">
      <span className="font-semibold">{name ?? address ?? "Unknown"}</span>
      {name !== null && address !== null ? (
        <span className="text-[12.5px] break-all text-muted-foreground">
          {" "}
          {address}
        </span>
      ) : null}
    </span>
  )
}

function ThreadMessage({
  message,
  from,
  now,
}: {
  message: Message
  from: string
  now: Date
}) {
  const recipients = [...message.to, ...message.cc].map(partyName).join(", ")
  return (
    <li>
      <MailCard className="gap-2">
        <div className="flex items-baseline justify-between gap-3">
          <Sender message={message} />
          <span className="flex shrink-0 items-center gap-2 text-[12.5px] text-muted-foreground">
            {message.unread === true ? (
              <Badge variant="secondary">Unread</Badge>
            ) : null}
            {messageTime(message.date, now)}
          </span>
        </div>
        {recipients === "" ? null : (
          <p className="text-[12.5px] break-words text-muted-foreground">
            To {recipients}
          </p>
        )}
        {message.signals.length === 0 ? null : (
          <MailSignalsBody
            state={{ status: "ready", signals: message.signals }}
            onRetry={() => {}}
          />
        )}
        {/* Text from outside: escaped, never HTML, and an address in it is never a link. */}
        <p className="text-sm break-words whitespace-pre-wrap">
          {message.text}
        </p>
        {message.textCut ? (
          <Link
            href={buildViewerUrl(message.documentId, null, from)}
            className="inline-flex min-h-11 items-center self-start text-sm underline underline-offset-4 md:min-h-0"
          >
            Read the whole message
          </Link>
        ) : null}
        {message.attachments.length === 0 ? null : (
          <ul
            aria-label="Attachments"
            className="flex flex-wrap gap-x-4 gap-y-1"
          >
            {message.attachments.map((file, index) => (
              <li
                key={`${file.name}-${String(index)}`}
                className="inline-flex min-w-0 items-center gap-1.5 text-sm"
              >
                <Paperclip
                  aria-hidden
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
                {file.documentId === null ? (
                  <span className="break-all">{file.name}</span>
                ) : (
                  <Link
                    href={buildViewerUrl(file.documentId, null, from)}
                    className="inline-flex min-h-11 items-center break-all underline underline-offset-4 md:min-h-0"
                  >
                    {file.name}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        )}
      </MailCard>
    </li>
  )
}

/** A thread's messages, oldest first as core sends them. */
export function ThreadMessages({
  state,
  retry,
  from,
  now,
}: {
  state: ThreadState
  retry: () => void
  /** The address the document viewer's Back returns to. */
  from: string
  now: Date
}) {
  if (state.status === "loading")
    return (
      <div aria-busy="true" className="mt-3.5 flex flex-col gap-3.5">
        <p role="status" className="sr-only">
          Loading the messages…
        </p>
        <Skeleton className="h-32 w-full rounded-xl" />
        <Skeleton className="h-32 w-full rounded-xl" />
      </div>
    )
  if (state.status === "failed")
    return (
      <div className="mt-3.5">
        <FailedLine onRetry={retry}>
          {state.reason === "not_found"
            ? "These messages are gone."
            : state.reason === "unreachable"
              ? "Can't reach Eido. The messages did not load."
              : "Could not load the messages."}
        </FailedLine>
      </div>
    )
  const { messages, total } = state.thread
  return (
    <>
      {messages.length < total ? (
        <p className="mt-3.5 text-[12.5px] text-muted-foreground">
          The newest {messages.length} of {total} messages
        </p>
      ) : null}
      <ul aria-label="Messages" className="flex flex-col">
        {messages.map((message) => (
          <ThreadMessage
            key={message.documentId}
            message={message}
            from={from}
            now={now}
          />
        ))}
      </ul>
    </>
  )
}
