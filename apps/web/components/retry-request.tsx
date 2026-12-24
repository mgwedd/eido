"use client"

import { Bubble, BubbleContent } from "@eido/ui/components/bubble"
import { Button } from "@eido/ui/components/button"
import { Message, MessageContent } from "@eido/ui/components/message"
import {
  Outcome,
  useProposalRequest,
  type RequestState,
} from "@/components/request-box"
import { useRefreshQueueCount } from "@/components/queue-count"
import { RunningLine } from "@/components/trace-lines"
import type { ProposalPicks } from "@/lib/proposals"

/** The refused request with its Propose again button, and the reply under it. */
export function RetryScreen({
  request,
  state,
  onRetry,
  onChoose,
  onKeepAsTodo,
}: {
  request: string
  state: RequestState
  onRetry: () => void
  /** Sends the request again with the mail connector, calendar or list the owner picked. */
  onChoose: (pick: ProposalPicks) => void
  /** Proposes the request as a Things to-do, word for word, without the model. */
  onKeepAsTodo: () => void
}) {
  const busy = state.status === "proposing"
  return (
    <section aria-label="Refused request" className="flex flex-col gap-3">
      <Message align="end">
        <MessageContent>
          <Bubble align="end" variant="muted">
            <BubbleContent
              className="text-base whitespace-pre-wrap"
              aria-label="Your request"
            >
              {request}
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 self-start"
        disabled={busy}
        onClick={onRetry}
      >
        {busy ? "Proposing…" : "Propose again"}
      </Button>
      {busy ? <RunningLine label="Proposing…" /> : null}
      {state.status === "done" ? (
        <Outcome
          outcome={state.outcome}
          onChoose={onChoose}
          onKeepAsTodo={onKeepAsTodo}
        />
      ) : null}
    </section>
  )
}

/**
 * Under a conversation about a refused request: sends the same request again, for when the owner
 * changed a setting the answer named, and offers the mail connector, calendar or list choice when
 * core asks for it.
 */
export function RetryRequest({ request }: { request: string }) {
  const refreshQueueCount = useRefreshQueueCount()
  const { state, submit, keepAsTodo } = useProposalRequest(
    (_request, response) => {
      if (response.status === "proposed") refreshQueueCount()
    }
  )
  return (
    <RetryScreen
      request={request}
      state={state}
      onRetry={() => submit(request)}
      onChoose={(pick) => submit(request, pick)}
      onKeepAsTodo={keepAsTodo}
    />
  )
}
