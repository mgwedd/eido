"use client"

import * as React from "react"

import { Button } from "@eido/ui/components/button"
import { SaveNotice, type BarNotice } from "@/components/access/access-bar"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import {
  anywayWords,
  heardWords,
  lastReadWords,
  LISTENING_WORDS,
  loadListening,
  stopListening,
  subjectOf,
  type Conversation,
  type ListeningLoad,
} from "@/lib/assistant-listening"
import { expiredUnlockUrl } from "@/lib/auth/unlock"

type Load = ListeningLoad | { status: "loading" }

/** Stands for all of them where one conversation's id is asked for. */
const ALL = "all"

function Row({
  conversation,
  busy,
  held,
  onStop,
}: {
  conversation: Conversation
  /** Its own stop is on its way. */
  busy: boolean
  /** Another one is. */
  held: boolean
  onStop: () => Promise<void>
}) {
  const id = React.useId()
  const subject = subjectOf(conversation)
  return (
    <li className="flex items-start justify-between gap-3 py-3">
      <div className="flex min-w-0 flex-col gap-0.5 text-sm">
        <h3 id={id} className="font-medium break-words">
          {subject}
        </h3>
        <p className="break-words text-muted-foreground">
          To {conversation.to.join(", ")}
        </p>
        <p>{heardWords(conversation)}</p>
        {conversation.byRules ? <p>{anywayWords(conversation)}</p> : null}
        <p className="text-xs text-muted-foreground">
          {lastReadWords(conversation)}
        </p>
      </div>
      <ConfirmButton
        strength="tap"
        action="Stop"
        variant="outline"
        className="min-h-11 shrink-0"
        aria-describedby={id}
        busy={busy}
        disabled={held}
        onConfirm={onStop}
      />
    </li>
  )
}

/** Every conversation an assistant hears, each with its Stop, for a given load. */
export function ListeningList({
  load,
  stopping,
  notice,
  onStop,
  onRetry,
}: {
  load: Load
  /** The id of the one being stopped, or "all". */
  stopping?: string
  notice: BarNotice | null
  /** Without an id it stops all of them. */
  onStop: (id?: string) => Promise<void>
  onRetry: () => void
}) {
  switch (load.status) {
    case "absent":
    case "expired":
      return null
    case "loading":
      return (
        <p role="status" className="text-sm text-muted-foreground">
          {LISTENING_WORDS.loading}
        </p>
      )
    case "unreachable":
    case "error":
      return (
        <div className="flex flex-col gap-3">
          <p role="alert" className="text-sm text-destructive">
            {LISTENING_WORDS[load.status]}
          </p>
          <Button
            variant="outline"
            className="min-h-11 self-start"
            onClick={onRetry}
          >
            Retry
          </Button>
        </div>
      )
    case "ready": {
      const { verified, conversations } = load.view
      const all = (action: string) => (
        <ConfirmButton
          strength="tap"
          action={action}
          variant="outline"
          className="min-h-11 self-start"
          busy={stopping === ALL}
          disabled={stopping !== undefined && stopping !== ALL}
          onConfirm={() => onStop()}
        />
      )
      return (
        <div className="flex flex-col gap-2">
          <SaveNotice notice={notice} />
          {!verified ? (
            <>
              <p role="alert" className="text-sm text-destructive">
                {LISTENING_WORDS.unverified}
              </p>
              {all("Stop all and start over")}
            </>
          ) : conversations.length === 0 ? (
            notice === null ? (
              <p className="text-sm text-muted-foreground">
                {LISTENING_WORDS.none}
              </p>
            ) : null
          ) : (
            <>
              <ul className="flex flex-col divide-y">
                {conversations.map((one) => (
                  <Row
                    key={one.id}
                    conversation={one}
                    busy={stopping === one.id}
                    held={stopping !== undefined && stopping !== one.id}
                    onStop={() => onStop(one.id)}
                  />
                ))}
              </ul>
              {conversations.length > 1 ? all("Stop all") : null}
              <p className="text-xs text-muted-foreground">
                {LISTENING_WORDS.after}
              </p>
            </>
          )}
        </div>
      )
    }
  }
}

/** What a stop came to, in words. */
function noticeAfter(next: ListeningLoad, id?: string): BarNotice {
  if (next.status !== "ready")
    return {
      role: "alert",
      text:
        next.status === "unreachable"
          ? LISTENING_WORDS.noAnswer
          : LISTENING_WORDS.notStopped,
    }
  const { verified, conversations } = next.view
  // Where nothing can be verified the list is empty, which says nothing of what was stopped.
  const still =
    !verified ||
    (id === undefined
      ? conversations.length > 0
      : conversations.some((one) => one.id === id))
  if (still) return { role: "alert", text: LISTENING_WORDS.notStopped }
  return {
    role: "status",
    text:
      id === undefined ? LISTENING_WORDS.stoppedAll : LISTENING_WORDS.stopped,
  }
}

/**
 * The replies an assistant hears, with a Stop for each. `only` shows one email's, and nothing at
 * all where that one is not heard. `readAgain` reads the list again whenever it changes.
 */
export function AssistantListening({
  only,
  readAgain = 0,
}: {
  only?: string
  readAgain?: number
}) {
  const id = React.useId()
  const [load, setLoad] = React.useState<Load>({ status: "loading" })
  const [stopping, setStopping] = React.useState<string>()
  const [notice, setNotice] = React.useState<BarNotice | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  const reading = React.useRef<AbortController>(null)

  React.useEffect(() => {
    const controller = new AbortController()
    reading.current = controller
    loadListening(controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return
        if (next.status === "expired")
          return window.location.replace(
            expiredUnlockUrl(window.location.pathname + window.location.search)
          )
        setLoad(keepShown<Load>(next))
      },
      () => {
        // Aborted on unmount or by a stop; nothing to show.
      }
    )
    return () => controller.abort()
  }, [attempt, readAgain])
  const read = () => setAttempt((n) => n + 1)
  useRefreshOnReturn(read, { paused: stopping !== undefined })

  async function stop(which?: string) {
    // What a read on its way answers may be from before this stop.
    reading.current?.abort()
    setNotice(null)
    setStopping(which ?? ALL)
    const next = await stopListening(which)
    setStopping(undefined)
    if (next.status === "expired")
      return window.location.replace(
        expiredUnlockUrl(window.location.pathname + window.location.search)
      )
    setNotice(noticeAfter(next, which))
    if (next.status === "ready") setLoad(next)
    else read()
  }

  if (load.status === "absent") return null
  const shown: Load =
    only === undefined || load.status !== "ready"
      ? load
      : {
          ...load,
          view: {
            verified: true,
            conversations: load.view.conversations.filter(
              (one) => one.id === only
            ),
          },
        }
  if (
    only !== undefined &&
    notice === null &&
    (shown.status !== "ready" || shown.view.conversations.length === 0)
  )
    return null
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="text-base font-semibold">
        Email replies Claude hears
      </h2>
      <ListeningList
        load={shown}
        {...(stopping === undefined ? {} : { stopping })}
        notice={notice}
        onStop={stop}
        onRetry={() => {
          setLoad({ status: "loading" })
          read()
        }}
      />
    </section>
  )
}
