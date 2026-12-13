"use client"

import * as React from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { TriangleAlert } from "lucide-react"
import type { CoreApiProposalResponse } from "@eido/schemas"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import { Field, FieldLabel } from "@eido/ui/components/field"
import { Textarea } from "@eido/ui/components/textarea"
import { useRefreshQueueCount } from "@/components/queue-count"
import { rejectionSeed, setAskSeed } from "@/lib/ask-seed"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  proposedMessage,
  rejectionMessage,
  REQUEST_MAX_LENGTH,
  requestProposals,
  type ProposalPicks,
  type ProposeResult,
} from "@/lib/proposals"

const REQUEST_INPUT_ID = "request-box-input"

export type RequestOutcome = Exclude<
  ProposeResult,
  { status: "unauthenticated" }
>
export type RequestState =
  | { status: "idle" }
  | { status: "proposing" }
  | { status: "done"; outcome: RequestOutcome }

type ProposedIntent = CoreApiProposalResponse["intents"][number]

function intentState(intent: ProposedIntent): string {
  return intent.tier === "approval" && intent.state === "pending"
    ? "pending · waiting in Queue below"
    : intent.state
}

function IntentList({ intents }: { intents: ProposedIntent[] }) {
  return (
    <ul className="flex flex-col divide-y">
      {intents.map((intent, index) => (
        <li
          key={intent.intentId}
          className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0"
        >
          <div className="flex min-w-0 flex-col items-start gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant={
                  intent.tier === "forbidden"
                    ? "destructive"
                    : intent.tier === "auto"
                      ? "secondary"
                      : "outline"
                }
              >
                {intent.tier}
              </Badge>
              <span className="font-mono text-sm">{intent.kind}</span>
            </div>
            <span className="text-sm text-muted-foreground">
              {intentState(intent)}
            </span>
            {rejectionMessage(intent.reason) === null ? null : (
              <span className="text-sm text-muted-foreground">
                {rejectionMessage(intent.reason)}
              </span>
            )}
          </div>
          <Link
            href={intent.activityHref}
            aria-label={`Open action ${String(index + 1)} in Activity`}
            className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
          >
            Activity
          </Link>
        </li>
      ))}
    </ul>
  )
}

function Notice({
  role,
  variant,
  children,
}: {
  role: "status" | "alert"
  variant?: "destructive"
  children: React.ReactNode
}) {
  return (
    <Alert role={role} variant={variant}>
      {role === "alert" ? <TriangleAlert aria-hidden /> : null}
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  )
}

/**
 * Core's `refused`: it stopped before the model gave a usable reply, so the gate was never asked.
 * The request box sends no seed, so `prompt_too_large` is the reason it can get.
 */
export function refusedMessage(reason: string | undefined): string {
  return reason === "prompt_too_large"
    ? "That request is too long for Eido to read. Shorten it and try again."
    : "Eido couldn't work on that request. Try again."
}

type PickOption = { value: string; label: string }

/** One tap on an option sends the request again with that pick; the options are core's own list. */
function ChoiceCard({
  name,
  question,
  options,
  onChoose,
}: {
  name: string
  question: string
  options: PickOption[]
  onChoose: (value: string) => void
}) {
  return (
    <Card aria-label={name}>
      <CardContent className="flex flex-col gap-3">
        <p role="status" className="text-sm font-medium">
          {question}
        </p>
        <div className="flex flex-wrap gap-2">
          {options.map((option) => (
            <Button
              key={option.value}
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => onChoose(option.value)}
            >
              {option.label}
            </Button>
          ))}
        </div>
      </CardContent>
    </Card>
  )
}

const LIST_CHOICES = {
  apple_calendar: {
    name: "Choose an Apple calendar",
    question: "Which calendar should this event go on?",
    pick: (value: string): ProposalPicks => ({ appleCalendar: value }),
  },
  apple_reminder_list: {
    name: "Choose an Apple reminders list",
    question: "Which reminders list should this reminder go in?",
    pick: (value: string): ProposalPicks => ({ appleReminderList: value }),
  },
  things_list: {
    name: "Choose a Things list",
    question: "Which Things list should this to-do go in?",
    pick: (value: string): ProposalPicks => ({ thingsList: value }),
  },
} as const

export function Outcome({
  outcome,
  onChoose,
}: {
  outcome: RequestOutcome
  onChoose: (pick: ProposalPicks) => void
}) {
  if (outcome.status === "unreachable")
    return (
      <Notice role="alert">
        Can&apos;t reach Eido on the Mac. Nothing was proposed.
      </Notice>
    )
  if (outcome.status === "error")
    return (
      <Notice role="alert" variant="destructive">
        Couldn&apos;t send the request. Try again.
      </Notice>
    )
  const { response } = outcome
  switch (response.status) {
    case "proposed":
      return (
        <Card aria-label="Proposals">
          <CardContent className="flex flex-col gap-3">
            <p role="status" className="text-sm font-medium">
              {proposedMessage(response.intents.length)}
            </p>
            <IntentList intents={response.intents} />
          </CardContent>
        </Card>
      )
    case "empty":
      return (
        <Notice role="status">
          Nothing to do. Eido found no action in that request.
        </Notice>
      )
    case "needs_connector":
      return (
        <ChoiceCard
          name="Choose a mail connector"
          question="Which mail account should this email use?"
          options={(response.connectors ?? []).map((choice) => ({
            value: choice.connector,
            label: choice.label,
          }))}
          onChoose={(connector) => onChoose({ connector })}
        />
      )
    case "needs_choice": {
      const target = response.choice
        ? LIST_CHOICES[response.choice.target]
        : undefined
      return target === undefined || response.choice === undefined ? (
        <Notice role="alert" variant="destructive">
          Couldn&apos;t send the request. Try again.
        </Notice>
      ) : (
        <ChoiceCard
          name={target.name}
          question={target.question}
          options={response.choice.options}
          onChoose={(value) => onChoose(target.pick(value))}
        />
      )
    }
    case "rejected":
      return (
        <Notice role="alert">
          Eido couldn&apos;t turn that into an action. Try rewording it.
        </Notice>
      )
    case "refused":
      return (
        <Notice role="alert" variant="destructive">
          {refusedMessage(response.reason)}
        </Notice>
      )
  }
}

/** The request box as designed: label, counter, Propose, and the reply under it. */
export function RequestScreen({
  state,
  text,
  onText,
  onSubmit,
  onChoose,
}: {
  state: RequestState
  text: string
  onText: (text: string) => void
  onSubmit: () => void
  /** Sends the request again with the mail connector, calendar or list the owner picked. */
  onChoose: (pick: ProposalPicks) => void
}) {
  const busy = state.status === "proposing"
  return (
    <section aria-label="Request" className="flex flex-col gap-3">
      <form
        aria-label="Ask Eido"
        onSubmit={(event) => {
          event.preventDefault()
          onSubmit()
        }}
      >
        <Card>
          <CardContent className="flex flex-col gap-3">
            <Field>
              <FieldLabel htmlFor={REQUEST_INPUT_ID}>
                Ask Eido to do something
              </FieldLabel>
              <Textarea
                id={REQUEST_INPUT_ID}
                rows={3}
                maxLength={REQUEST_MAX_LENGTH}
                value={text}
                readOnly={busy}
                aria-busy={busy}
                onChange={(event) => onText(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    (event.metaKey || event.ctrlKey)
                  ) {
                    event.preventDefault()
                    event.currentTarget.form?.requestSubmit()
                  }
                }}
              />
            </Field>
            <div className="flex items-center justify-between gap-3">
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {`${String(text.length)} / ${String(REQUEST_MAX_LENGTH)}`}
              </span>
              <Button
                type="submit"
                className="min-h-11"
                disabled={busy || text.trim() === ""}
              >
                {busy ? "Proposing…" : "Propose"}
              </Button>
            </div>
          </CardContent>
        </Card>
      </form>
      {busy ? (
        <p role="status" className="sr-only">
          Proposing…
        </p>
      ) : null}
      {state.status === "done" ? (
        <Outcome outcome={state.outcome} onChoose={onChoose} />
      ) : null}
    </section>
  )
}

/**
 * Sends requests to core and holds the reply. `onAnswered` runs for every reply core gave, with
 * the request it answers. A session that ended goes to unlock.
 */
export function useProposalRequest(
  onAnswered: (request: string, response: CoreApiProposalResponse) => void
): {
  state: RequestState
  submit: (text: string, pick?: ProposalPicks) => void
} {
  const [state, setState] = React.useState<RequestState>({ status: "idle" })
  const lock = React.useRef(false)
  const pending = React.useRef<AbortController | null>(null)
  // The request core asked about, and what the owner picked so far: a pick answers that request,
  // not what the box holds now, and a request core asks about twice keeps its earlier picks.
  const asked = React.useRef("")
  const picked = React.useRef<ProposalPicks>({})
  React.useEffect(() => () => pending.current?.abort(), [])

  async function send(text: string, pick?: ProposalPicks) {
    const request = pick === undefined ? text.trim() : asked.current
    if (lock.current || request === "") return
    asked.current = request
    picked.current = pick === undefined ? {} : { ...picked.current, ...pick }
    lock.current = true
    const controller = new AbortController()
    pending.current = controller
    setState({ status: "proposing" })
    const result = await requestProposals(
      request,
      controller.signal,
      picked.current
    )
    lock.current = false
    if (controller.signal.aborted) return
    if (result.status === "unauthenticated") {
      window.location.replace(
        expiredUnlockUrl(window.location.pathname + window.location.search)
      )
      return
    }
    setState({ status: "done", outcome: result })
    if (result.status === "answered") onAnswered(request, result.response)
  }

  return { state, submit: (text, pick) => void send(text, pick) }
}

/** Sends the request to core. After a proposal, `onProposed` lets the queue below reload and the nav count recounts. */
export function RequestBox({ onProposed }: { onProposed: () => void }) {
  const refreshQueueCount = useRefreshQueueCount()
  const router = useRouter()
  const [text, setText] = React.useState("")
  const { state, submit } = useProposalRequest((request, response) => {
    if (response.status !== "proposed") return
    setText("")
    onProposed()
    refreshQueueCount()
    // The gate refused every intent: Ask explains why. Anything else stays here.
    const seed = rejectionSeed(request, response)
    if (seed === undefined) return
    setAskSeed(seed)
    router.push("/ask")
  })

  return (
    <RequestScreen
      state={state}
      text={text}
      onText={setText}
      onSubmit={() => submit(text)}
      onChoose={(pick) => submit(text, pick)}
    />
  )
}
