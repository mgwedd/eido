"use client"

import * as React from "react"
import { ChevronRight, SlidersHorizontal } from "lucide-react"

import { Button } from "@eido/ui/components/button"
import { useChat } from "@/components/ask-chat"
import { LeaningsView } from "@/components/ask-leanings"
import { AskSearchView } from "@/components/ask-search"
import { ThreadList } from "@/components/ask-threads"
import { ReadProblem } from "@/components/day-section"
import { LoadingRows } from "@/components/list-parts"
import { useOpenThing, type ThingProps } from "@/components/things/context"
import { useRetryOnReturn } from "@/hooks/use-refresh-on-return"

/** How many conversations the card lists before the rest move to full size. */
const SHORT = 5

/** The conversations, a search over all of them, and what eido leans towards from them. */
export default function ChatsCard({ params, size }: ThingProps) {
  const chat = useChat()
  const open = useOpenThing()
  const [leanings, setLeanings] = React.useState(false)
  const { threads, threadsRead, threadId, selectThread } = chat
  const { reloadThreads, focusBox } = chat
  React.useEffect(() => reloadThreads(), [reloadThreads])
  useRetryOnReturn(threadsRead === "error", reloadThreads)
  const names = React.useMemo(
    () =>
      new Map(
        threads
          .filter((thread) => thread.scope !== null)
          .map((thread) => [thread.id, thread.name])
      ),
    [threads]
  )
  if (leanings) return <LeaningsView onBack={() => setLeanings(false)} />
  const listed = size === "full" ? threads : threads.slice(0, SHORT)
  const more = threads.length - listed.length
  return (
    <AskSearchView
      search={params["search"]}
      conversation={params["conversation"]}
      turn={params["turn"]}
      threadNames={names}
      onNewQuestion={focusBox}
      {...(size === "full"
        ? {
            onOpenAlone: (found) => open("chats", found, { full: true }),
          }
        : {})}
    >
      <ThreadList list={listed} openId={threadId} onSelect={selectThread} />
      {threadsRead === "loading" && (
        <LoadingRows label="Loading chats…" rows={2} />
      )}
      {threadsRead === "error" && (
        <ReadProblem text="Couldn't load your chats." onRetry={reloadThreads} />
      )}
      <div className="flex flex-wrap gap-2">
        {more > 0 && (
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => open("chats", params, { full: true })}
          >
            {more} more
            <ChevronRight aria-hidden />
          </Button>
        )}
        <Button
          variant="outline"
          className="min-h-11"
          onClick={() => setLeanings(true)}
        >
          <SlidersHorizontal aria-hidden />
          Leanings
        </Button>
      </div>
    </AskSearchView>
  )
}
