"use client"

import * as React from "react"
import { Archive, CircleAlert, Folder } from "lucide-react"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@eido/ui/components/select"
import { Skeleton } from "@eido/ui/components/skeleton"
import { QuestionBubble } from "@/components/ask-turn"
import {
  scopeLine,
  threadSubline,
  type StoredTurn,
  type Thread,
} from "@/lib/ask-threads"

/** What the open thread's stored conversation is doing. */
export type TranscriptState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; turns: readonly StoredTurn[] }

/** Everything the Ask screen needs to show and switch threads. */
export type ThreadsProps = {
  list: readonly Thread[]
  open: Thread
  transcript: TranscriptState
  /** Decides whether a thread's last activity needs a year. Defaults to the current time. */
  now?: Date
  onSelect: (id: string) => void
  onRetryTranscript: () => void
}

function ArchivedChip() {
  return (
    <Badge variant="outline" className="shrink-0">
      Archived
    </Badge>
  )
}

/** The thread list beside the conversation on a wide screen. */
export function ThreadRail({
  list,
  open,
  now,
  onSelect,
}: Pick<ThreadsProps, "list" | "open" | "now" | "onSelect">) {
  return (
    <aside
      aria-label="Threads"
      className="hidden w-60 shrink-0 flex-col gap-1 self-start md:sticky md:top-4 md:flex"
    >
      <ul className="flex flex-col gap-1">
        {list.map((thread) => (
          <li key={thread.id}>
            <Button
              variant={thread.id === open.id ? "secondary" : "ghost"}
              className="h-auto min-h-11 w-full justify-between gap-2 py-2 text-left whitespace-normal"
              aria-current={thread.id === open.id ? "true" : undefined}
              onClick={() => onSelect(thread.id)}
            >
              <span className="flex min-w-0 flex-col items-start">
                <span className="max-w-full break-words">{thread.name}</span>
                <span className="text-xs font-normal text-muted-foreground">
                  {threadSubline(thread, now)}
                </span>
              </span>
              {thread.archived && <ArchivedChip />}
            </Button>
          </li>
        ))}
      </ul>
    </aside>
  )
}

/** The thread switcher under the header on a phone. */
export function ThreadBar({
  list,
  open,
  now,
  onSelect,
}: Pick<ThreadsProps, "list" | "open" | "now" | "onSelect">) {
  return (
    <div className="md:hidden">
      <Select
        value={open.id}
        onValueChange={(value) => {
          if (typeof value === "string") onSelect(value)
        }}
      >
        <SelectTrigger
          aria-label="Switch thread"
          className="h-auto min-h-11 w-full"
        >
          <SelectValue>
            <span className="truncate">{open.name}</span>
            {open.archived && <ArchivedChip />}
          </SelectValue>
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false}>
          {list.map((thread) => (
            <SelectItem key={thread.id} value={thread.id} className="min-h-11">
              <span className="flex min-w-0 flex-col items-start">
                <span>{thread.name}</span>
                <span className="text-xs text-muted-foreground">
                  {threadSubline(thread, now)}
                </span>
              </span>
              {thread.archived && <ArchivedChip />}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

/** What a bound thread searches; the Main thread has no scope line. */
export function ThreadScope({ thread }: { thread: Thread }) {
  const line = scopeLine(thread)
  if (line === undefined) return null
  return (
    <p className="flex items-center gap-2 text-sm text-muted-foreground">
      <Folder aria-hidden className="size-4 shrink-0" />
      <span className="break-words">{line}</span>
    </p>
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
      className="flex flex-col gap-3"
    >
      {[0, 1].map((key) => (
        <Card key={key}>
          <CardContent className="flex flex-col gap-2">
            <Skeleton className="h-4 w-[55%]" />
            <Skeleton className="h-4 w-[35%]" />
          </CardContent>
        </Card>
      ))}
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
      {turns.map((turn) =>
        turn.role === "user" ? (
          <QuestionBubble key={turn.id} question={turn.text} />
        ) : (
          <article key={turn.id} aria-label="Eido's answer">
            <Card>
              <CardContent>
                <p className="break-words whitespace-pre-wrap">{turn.text}</p>
              </CardContent>
            </Card>
          </article>
        )
      )}
    </>
  )
}
