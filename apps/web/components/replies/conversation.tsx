"use client"

import * as React from "react"
import Link from "next/link"
import { Paperclip } from "lucide-react"
import type { CoreApiMailThread } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { ReadProblem } from "@/components/day-section"
import { LoadingRows } from "@/components/list-parts"
import { MailSignalsBody } from "@/components/mail-signals"
import { Said } from "@/components/replies/parts"
import type { Read } from "@/components/replies/use-conversation"
import { formatDayTime } from "@/lib/activity"
import { foldText } from "@/lib/queue/fold"
import { oneLine, plain } from "@/lib/replies/plain"
import { count, partyName } from "@/lib/replies/waiter"
import { thingHref } from "@/lib/things"
import { documentParams } from "@/lib/viewer-url"

type Message = CoreApiMailThread["messages"][number]

const documentHref = (id: string) => thingHref("document", documentParams(id))

/** A long message starts folded in a card, and says how much more there is. */
function MessageText({ text, whole }: { text: string; whole: boolean }) {
  const [opened, setOpened] = React.useState(false)
  const fold = foldText(plain(text))
  if (fold === null || whole || opened) return <Said>{text}</Said>
  return (
    <>
      <Said>{fold.head}</Said>
      <Button
        variant="ghost"
        className="-ml-3 min-h-11 self-start px-3 text-muted-foreground"
        onClick={() => setOpened(true)}
      >
        {fold.rest}
      </Button>
    </>
  )
}

function MessageItem({
  message,
  now,
  whole,
}: {
  message: Message
  now: Date
  whole: boolean
}) {
  const { sender, fromOwner, date, attachments, signals } = message
  const others = [...message.to, ...message.cc]
  const address = oneLine(sender.address, "")
  return (
    <li className="flex min-w-0 flex-col gap-1.5 py-3">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <bdi className="font-medium">
            {fromOwner ? "You" : partyName(sender)}
          </bdi>
          {/* A name is whatever the sender wrote. In a card the reply's own "To" has the address. */}
          {!whole ||
          fromOwner ||
          sender.name === null ||
          address === "" ? null : (
            <bdi className="text-muted-foreground"> {address}</bdi>
          )}
        </span>
        <span className="shrink-0 text-muted-foreground">
          {message.unread === true ? "Unread, " : null}
          {date === null || Number.isNaN(Date.parse(date))
            ? null
            : formatDayTime(date, now)}
        </span>
      </div>
      {whole && others.length > 1 ? (
        <p className="text-sm [overflow-wrap:anywhere] text-muted-foreground">
          To <bdi>{others.map(partyName).join(", ")}</bdi>
        </p>
      ) : null}
      {signals.length === 0 ? null : (
        <MailSignalsBody
          state={{ status: "ready", signals }}
          onRetry={() => undefined}
        />
      )}
      <MessageText text={message.text} whole={whole} />
      {message.textCut ? (
        <Link
          href={documentHref(message.documentId)}
          className="inline-flex min-h-11 items-center self-start text-sm underline underline-offset-4"
        >
          Open the whole message
        </Link>
      ) : null}
      {attachments.length === 0 ? null : (
        <ul aria-label="Attachments" className="flex flex-wrap gap-x-4 text-sm">
          {attachments.map((file, index) => {
            const name = oneLine(file.name, "Unnamed file")
            return (
              <li
                key={index}
                className="inline-flex min-h-11 min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]"
              >
                <Paperclip
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground"
                />
                {file.documentId === null ? (
                  <bdi>{name}</bdi>
                ) : (
                  <Link
                    href={documentHref(file.documentId)}
                    className="inline-flex min-h-11 items-center underline underline-offset-4"
                  >
                    <bdi>{name}</bdi>
                  </Link>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </li>
  )
}

/** The newest messages, oldest first, with the ones before them one press away. */
export function Conversation({
  read,
  onRetry,
  now,
  whole,
}: {
  read: Read<CoreApiMailThread>
  onRetry: () => void
  now: Date
  /** Full size: more of them, and each one to its end. */
  whole: boolean
}) {
  const [all, setAll] = React.useState(false)
  if (read.status === "loading")
    return <LoadingRows label="Loading the messages…" rows={2} />
  if (read.status === "failed")
    return read.reason === "not_found" ? (
      <p role="status" className="py-2 text-sm text-muted-foreground">
        These messages are gone.
      </p>
    ) : (
      <ReadProblem text="Couldn't load the messages." onRetry={onRetry} />
    )
  const { messages, total } = read.value
  const recent = whole ? 5 : 2
  // Folding away a single message would cost as much room as it saves.
  const shown =
    all || messages.length <= recent + 1 ? messages : messages.slice(-recent)
  const folded = messages.length - shown.length
  const missing = total - messages.length
  return (
    <div className="flex flex-col">
      {folded > 0 ? (
        <Button
          variant="ghost"
          className="-ml-3 min-h-11 self-start px-3 text-muted-foreground"
          onClick={() => setAll(true)}
        >
          {count(folded, "earlier message")}
        </Button>
      ) : missing > 0 ? (
        <p className="py-2 text-sm text-muted-foreground">
          {count(missing, "older message")} not shown
        </p>
      ) : null}
      <ul aria-label="Messages" className="flex flex-col divide-y">
        {shown.map((message) => (
          <MessageItem
            // Card and full size are the same card, so a message is opened again at the new size.
            key={`${message.documentId} ${String(whole)}`}
            message={message}
            now={now}
            whole={whole}
          />
        ))}
      </ul>
    </div>
  )
}
