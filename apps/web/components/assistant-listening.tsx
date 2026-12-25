"use client"

import * as React from "react"

import { Button } from "@eido/ui/components/button"
import { SaveNotice, type BarNotice } from "@/components/access/access-bar"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { DaySection, ReadProblem } from "@/components/day-section"
import { Exact } from "@/components/exact"
import { InfoTip } from "@/components/info-tip"
import { useOpenThing, type ThingSize } from "@/components/things/context"
import { Dot, ThingRow, ThingRows } from "@/components/things/marks"
import { ProblemLine } from "@/components/trace-lines"
import { signedOut } from "@/hooks/use-read"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSecondPressOver } from "@/hooks/use-second-press"
import { useWorkChanged } from "@/hooks/use-work-changed"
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

type Load = ListeningLoad | { status: "loading" }

/** Stands for all of them where one conversation's id is asked for. */
const ALL = "all"

/** How many a card lists before "N more" opens it full size. */
const CARD_ROWS = 3

function Row({
  conversation,
  busy,
  held,
  onStop,
}: {
  conversation: Conversation
  /** Its own stop is on its way. */
  busy: boolean
  /** It takes no press now. */
  held: boolean
  onStop: () => Promise<void>
}) {
  const id = React.useId()
  return (
    <li>
      <ThingRow
        mark={<Dot mark="so" />}
        title={
          <span id={id}>
            <Exact>{subjectOf(conversation)}</Exact>
          </span>
        }
        detail={
          <>
            <span className="block">
              To <Exact>{conversation.to.join(", ")}</Exact>
            </span>
            <span className="block text-foreground">
              {heardWords(conversation)}
            </span>
            {conversation.byRules ? (
              <span className="block text-foreground">
                {anywayWords(conversation)}
              </span>
            ) : null}
            <span className="block">{lastReadWords(conversation)}</span>
          </>
        }
      >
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
      </ThingRow>
    </li>
  )
}

/** Every conversation an assistant hears, each with its Stop. Nothing at all where there is none. */
export function ListeningList({
  load,
  size = "full",
  stopping,
  notice,
  onStop,
  onRetry,
  onMore,
}: {
  load: Load
  size?: ThingSize
  /** The id of the one being stopped, or "all". */
  stopping?: string | undefined
  notice: BarNotice | null
  /** Without an id it stops all of them. */
  onStop: (id?: string) => Promise<void>
  onRetry: () => void
  /** From a card that does not list all of them. */
  onMore?: () => void
}) {
  const view = load.status === "ready" ? load.view : undefined
  // Once one is stopped, another Stop stands where it was.
  const pressable = useSecondPressOver(
    view === undefined
      ? null
      : `heard ${view.conversations.map(({ id }) => id).join(" ")}`,
    false
  )
  if (view === undefined)
    return load.status === "unreachable" || load.status === "error" ? (
      <ReadProblem text={LISTENING_WORDS[load.status]} onRetry={onRetry} />
    ) : null
  const { verified, conversations } = view
  if (verified && conversations.length === 0 && notice === null) return null
  const shown =
    size === "card" ? conversations.slice(0, CARD_ROWS) : conversations
  const hidden = conversations.length - shown.length
  const all = (action: string) => (
    <ConfirmButton
      strength="tap"
      action={action}
      variant="outline"
      className="min-h-11"
      busy={stopping === ALL}
      disabled={!pressable || (stopping !== undefined && stopping !== ALL)}
      onConfirm={() => onStop()}
    />
  )
  return (
    <DaySection
      title="Email replies Claude hears"
      aside={
        <InfoTip label="How hearing replies ends">
          It ends by itself on the day shown, or when you give Claude less of
          your email. What Claude read already can’t be taken back.
        </InfoTip>
      }
    >
      <SaveNotice notice={notice} />
      {verified ? null : (
        <ProblemLine>{LISTENING_WORDS.unverified}</ProblemLine>
      )}
      {shown.length === 0 ? null : (
        <ThingRows>
          {shown.map((one) => (
            <Row
              key={one.id}
              conversation={one}
              busy={stopping === one.id}
              held={
                !pressable || (stopping !== undefined && stopping !== one.id)
              }
              onStop={() => onStop(one.id)}
            />
          ))}
        </ThingRows>
      )}
      <div className="flex flex-wrap gap-2 empty:hidden">
        {!verified
          ? all("Stop all and start over")
          : conversations.length > 1
            ? all("Stop all")
            : null}
        {hidden > 0 ? (
          <Button
            variant="ghost"
            className="min-h-11 text-muted-foreground"
            onClick={onMore}
          >
            {hidden} more
          </Button>
        ) : null}
      </div>
    </DaySection>
  )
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
 * all where that one is not heard. It is read again once something was sent, or the rules changed.
 */
export function AssistantListening({
  only,
  size = "full",
}: {
  only?: string
  size?: ThingSize
}) {
  const open = useOpenThing()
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
        if (next.status === "expired") return signedOut()
        setLoad(keepShown<Load>(next))
      },
      () => {
        // Aborted on unmount or by a stop; nothing to show.
      }
    )
    return () => controller.abort()
  }, [attempt])
  const read = React.useCallback(() => setAttempt((n) => n + 1), [])
  const paused = stopping !== undefined
  useRefreshOnReturn(read, { paused })
  const changed = useWorkChanged(read, { paused })

  async function stop(which?: string) {
    // What a read on its way answers may be from before this stop.
    reading.current?.abort()
    setNotice(null)
    setStopping(which ?? ALL)
    const next = await stopListening(which)
    setStopping(undefined)
    if (next.status === "expired") return signedOut()
    setNotice(noticeAfter(next, which))
    if (next.status !== "ready") return read()
    setLoad(next)
    changed()
  }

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
  // A change that is no email has nothing to say about replies, not even that they could not be read.
  if (only !== undefined && shown.status !== "ready") return null
  return (
    <ListeningList
      load={shown}
      size={size}
      stopping={stopping}
      notice={notice}
      onStop={stop}
      onRetry={() => {
        setLoad({ status: "loading" })
        read()
      }}
      onMore={() => open("access", {}, { full: true })}
    />
  )
}
