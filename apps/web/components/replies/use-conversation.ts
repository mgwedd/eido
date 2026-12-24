"use client"

import * as React from "react"
import type { CoreApiMailThread } from "@eido/schemas"
import { goToUnlock } from "@/components/approval-parts"
import {
  replySource,
  type Answer,
  type PreparedReply,
  type Refusal,
} from "@/lib/replies/core"
import type { Waiter } from "@/lib/replies/waiter"

export type Read<T> =
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "failed"; reason: Refusal }

const LOADING = { status: "loading" } as const
/** How often a reply that is still being prepared is asked for. */
const PREPARING_MS = 15_000

/**
 * Reads one thing again whenever `key` changes, behind what is shown: a later read that fails
 * leaves it there.
 */
function useRead<T>(
  key: string,
  load: (signal: AbortSignal) => Promise<Answer<T>>
): [Read<T>, () => void] {
  const [read, setRead] = React.useState<Read<T>>(LOADING)
  const [attempt, setAttempt] = React.useState(0)
  const start = React.useEffectEvent(load)
  React.useEffect(() => {
    const controller = new AbortController()
    void start(controller.signal).then((answer) => {
      if (controller.signal.aborted) return
      if (!answer.ok && answer.reason === "unauthenticated") return goToUnlock()
      setRead((current) =>
        answer.ok
          ? { status: "ready", value: answer.value }
          : current.status === "ready"
            ? current
            : { status: "failed", reason: answer.reason }
      )
    })
    return () => controller.abort()
  }, [key, attempt])
  const again = React.useCallback(() => {
    setRead((current) => (current.status === "failed" ? LOADING : current))
    setAttempt((n) => n + 1)
  }, [])
  return [read, again]
}

/** The messages of the conversation a message belongs to. */
export const useConversation = (
  doc: string
): [Read<CoreApiMailThread>, () => void] =>
  useRead(doc, (signal) => replySource.conversation(doc, signal))

/** What core prepared for an owed reply, asked for again while it is still being made. */
export function usePrepared(waiter: Waiter): [Read<PreparedReply>, () => void] {
  const { obligationId, doc, prepared, outOfDate } = waiter
  const [read, again] = useRead(
    [obligationId, doc, prepared, outOfDate].join(" "),
    (signal) => replySource.prepared(obligationId, signal)
  )
  const preparing = read.status === "ready" && read.value.state === "preparing"
  React.useEffect(() => {
    if (!preparing) return
    const timer = window.setInterval(again, PREPARING_MS)
    return () => window.clearInterval(timer)
  }, [preparing, again])
  return [read, again]
}
