"use client"

import * as React from "react"
import {
  Archive,
  ChevronRight,
  CircleAlert,
  Folder,
  MessageSquare,
} from "lucide-react"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { MessageScrollerItem } from "@eido/ui/components/message-scroller"
import { Skeleton } from "@eido/ui/components/skeleton"
import { PlainReply, QuestionBubble } from "@/components/ask-turn"
import { ThingRows } from "@/components/things/marks"
import { threadSubline, type StoredTurn, type Thread } from "@/lib/ask-threads"

/** What the open thread's stored conversation is doing. */
export type TranscriptState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; turns: readonly StoredTurn[] }

function ArchivedChip() {
  return (
    <Badge variant="outline" className="shrink-0">
      Archived
    </Badge>
  )
}

/** The conversations, newest first after the main one; a press moves the chat to it. */
export function ThreadList({
  list,
  openId,
  now,
  onSelect,
}: {
  list: readonly Thread[]
  openId: string
  /** Decides whether a thread's last activity needs a year. Defaults to the current time. */
  now?: Date
  onSelect: (id: string) => void
}) {
  return (
    <ThingRows aria-label="Conversations">
      {list.map((thread) => (
        <li key={thread.id}>
          <Button
            variant="ghost"
            className="h-auto min-h-12 w-full justify-start gap-3 rounded-none px-0 py-1.5 text-left whitespace-normal hover:bg-transparent hover:underline"
            aria-current={thread.id === openId ? "true" : undefined}
            onClick={() => onSelect(thread.id)}
          >
            {thread.scope === null ? (
              <MessageSquare aria-hidden className="text-muted-foreground" />
            ) : (
              <Folder aria-hidden className="text-muted-foreground" />
            )}
            <span className="flex min-w-0 flex-1 flex-col items-start">
              <span className="max-w-full text-base break-words">
                {thread.name}
              </span>
              <span className="text-sm font-normal text-muted-foreground">
                {threadSubline(thread, now)}
              </span>
            </span>
            {thread.archived && <ArchivedChip />}
            {thread.id === openId ? (
              <Badge variant="secondary">Open now</Badge>
            ) : (
              <ChevronRight aria-hidden className="text-muted-foreground" />
            )}
          </Button>
        </li>
      ))}
    </ThingRows>
  )
}

export function ArchivedNotice() {
  return (
    <Alert role="status">
      <Archive aria-hidden />
      <AlertDescription>
        This thread is archived and read-only.
      </AlertDescription>
    </Alert>
  )
}

export function TranscriptLoading() {
  return (
    <div
      role="status"
      aria-label="Loading conversation"
      aria-busy="true"
      className="flex flex-1 flex-col gap-3"
    >
      <Skeleton className="h-10 w-2/5 self-end rounded-3xl" />
      <Skeleton className="h-4 w-4/5" />
      <Skeleton className="h-4 w-3/5" />
    </div>
  )
}

export function TranscriptError({ onRetry }: { onRetry: () => void }) {
  return (
    <Alert variant="destructive">
      <CircleAlert aria-hidden />
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
        <span>Couldn&apos;t load this conversation. Try again.</span>
        <Button variant="outline" className="min-h-11" onClick={onRetry}>
          Retry
        </Button>
      </AlertDescription>
    </Alert>
  )
}

/** The turns core stored for a thread. They keep no citations or counts, so each reads as text. */
export function StoredTranscript({ turns }: { turns: readonly StoredTurn[] }) {
  return (
    <>
      {turns.map((turn) => (
        <MessageScrollerItem
          key={turn.id}
          messageId={turn.id}
          scrollAnchor={turn.role === "user"}
        >
          {turn.role === "user" ? (
            <QuestionBubble question={turn.text} />
          ) : (
            <PlainReply text={turn.text} />
          )}
        </MessageScrollerItem>
      ))}
    </>
  )
}
