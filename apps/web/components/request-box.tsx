"use client"

import * as React from "react"
import Link from "next/link"
import {
  CircleCheck,
  CircleHelp,
  CircleSlash,
  Hourglass,
  Info,
  TriangleAlert,
} from "lucide-react"
import { unreadApps, type CoreApiProposalResponse } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Trace, TraceIcon, TraceLine } from "@eido/ui/components/trace"
import { OutcomeLine, ProblemLine, RunningLine } from "@/components/trace-lines"
import { MODEL_DOWN_TEXT, UNCONFIRMED_TEXT } from "@/lib/ask"
import { goToUnlock } from "@/lib/auth/unlock"
import {
  proposalOutcome,
  proposedMessage,
  proposeTodo,
  requestProposals,
  type ProposalPicks,
  type ProposeResult,
} from "@/lib/proposals"
import { thingHref } from "@/lib/things"
import { describeKind } from "@/lib/today"

export type RequestOutcome = Exclude<
  ProposeResult,
  { status: "unauthenticated" }
>
export type RequestState =
  | { status: "idle" }
  | { status: "proposing" }
  | { status: "done"; outcome: RequestOutcome }

type ProposedIntent = CoreApiProposalResponse["intents"][number]

function IntentIcon({ intent }: { intent: ProposedIntent }) {
  switch (intent.state) {
    case "rejected":
      return <CircleSlash />
    case "failed":
      return <TriangleAlert />
    case "executed":
      return <CircleCheck />
    default:
      return <Hourglass />
  }
}

/** What each proposal became, one line per action, with the way to its record. */
function IntentList({ intents }: { intents: ProposedIntent[] }) {
  return (
    <ul className="flex flex-col gap-2">
      {intents.map((intent, index) => (
        <li
          key={intent.intentId}
          className="flex items-start justify-between gap-3"
        >
          <TraceLine className="items-start">
            <TraceIcon className="mt-0.5">
              <IntentIcon intent={intent} />
            </TraceIcon>
            <span className="flex min-w-0 flex-col gap-1">
              {intent.title === undefined ? null : (
                <span className="font-medium break-words text-foreground">
                  {intent.title}
                </span>
              )}
              <span className="text-foreground">
                {describeKind(intent.kind)}
              </span>
              <span>{proposalOutcome(intent)}</span>
            </span>
          </TraceLine>
          <Link
            href={thingHref("done", { intent: intent.intentId })}
            aria-label={`Open action ${String(index + 1)} in What eido did`}
            className="-my-2.5 inline-flex min-h-11 shrink-0 items-center text-sm underline underline-offset-4"
          >
            Details
          </Link>
        </li>
      ))}
    </ul>
  )
}

/**
 * Core's `refused`: it got no usable reply from the model, so the gate was never asked. A request
 * carries no seed, so it was too long, or an app on the Mac that it needed could not be read.
 */
export function refusedMessage(reason: string | undefined): string {
  if (reason === "prompt_too_large")
    return "That request is too long to read. Shorten it."
  const apps = unreadApps(reason)
  return apps === undefined
    ? "eido couldn't work on that. Try again."
    : `Can't reach ${apps} on your Mac. Nothing was proposed.`
}

/** What became of the part of a request that was not proposed with the rest, if there is one. */
function missingPart({
  status,
  reason,
}: CoreApiProposalResponse): string | undefined {
  // Not even a question about the rest is asked: its answer would send the whole request again.
  if (status !== "proposed")
    return "eido couldn't turn the rest into an action. Ask for it on its own."
  const apps = unreadApps(reason)
  return apps === undefined
    ? undefined
    : `Can't reach ${apps} on your Mac, so that part was not proposed.`
}

type PickOption = { value: string; label: string }

/** One tap on an option sends the request again with that pick; the options are core's own list. */
function ChoiceSuggestions({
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
    <section aria-label={name} className="flex flex-col gap-3">
      <OutcomeLine icon={<CircleHelp />}>
        <span className="text-foreground">{question}</span>
      </OutcomeLine>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <Button
            key={option.value}
            type="button"
            variant="outline"
            className="h-auto min-h-11 max-w-full text-left whitespace-normal"
            onClick={() => onChoose(option.value)}
          >
            {option.label}
          </Button>
        ))}
      </div>
    </section>
  )
}

const LIST_CHOICES = {
  apple_calendar: {
    name: "Choose an Apple calendar",
    question: "Which calendar?",
    pick: (value: string): ProposalPicks => ({ appleCalendar: value }),
  },
  apple_reminder_list: {
    name: "Choose an Apple reminders list",
    question: "Which reminders list?",
    pick: (value: string): ProposalPicks => ({ appleReminderList: value }),
  },
  things_list: {
    name: "Choose a Things list",
    question: "Which Things list?",
    pick: (value: string): ProposalPicks => ({ thingsList: value }),
  },
} as const

/**
 * Whether the request came to nothing though eido can be reached: the model is down, gave no usable
 * reply or found nothing to do. The owner's words can still be kept as a to-do.
 */
function canKeepAsTodo(outcome: RequestOutcome): boolean {
  if (outcome.status === "unreachable" || outcome.status === "unconfirmed")
    return false
  if (outcome.status !== "answered") return true
  // Kept as written, a request would add again the part that was proposed.
  const { status, intents } = outcome.response
  return (
    intents.length === 0 && ["empty", "rejected", "refused"].includes(status)
  )
}

function KeepAsTodoButton({ onClick }: { onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="outline"
      className="min-h-11 self-start"
      onClick={onClick}
    >
      Add it to Things as written
    </Button>
  )
}

export function Outcome({
  outcome,
  onChoose,
  onKeepAsTodo,
}: {
  outcome: RequestOutcome
  onChoose: (pick: ProposalPicks) => void
  /** Proposes the owner's words as a Things to-do, without the model. */
  onKeepAsTodo: () => void
}) {
  return (
    <>
      <OutcomeBody outcome={outcome} onChoose={onChoose} />
      {canKeepAsTodo(outcome) ? (
        <KeepAsTodoButton onClick={onKeepAsTodo} />
      ) : null}
    </>
  )
}

function OutcomeBody({
  outcome,
  onChoose,
}: {
  outcome: RequestOutcome
  onChoose: (pick: ProposalPicks) => void
}) {
  if (outcome.status === "unreachable")
    return (
      <ProblemLine>
        Can&apos;t reach eido on the Mac. Nothing was proposed.
      </ProblemLine>
    )
  if (outcome.status === "unconfirmed")
    return <ProblemLine>{UNCONFIRMED_TEXT}</ProblemLine>
  if (outcome.status === "model_down")
    return <ProblemLine>{MODEL_DOWN_TEXT} Nothing was proposed.</ProblemLine>
  if (outcome.status === "limited")
    return (
      <ProblemLine>
        Too many requests this hour. Nothing was proposed. Try again later.
      </ProblemLine>
    )
  if (outcome.status === "error")
    return <ProblemLine>Couldn&apos;t send the request. Try again.</ProblemLine>
  const { response } = outcome
  const missing = missingPart(response)
  // A request whose later part came to nothing still left the proposals before it.
  switch (response.intents.length > 0 ? "proposed" : response.status) {
    case "proposed":
      return (
        <section aria-label="Proposals">
          {/* One action says what became of it itself. */}
          {response.intents.length === 1 ? (
            <div role="status">
              <IntentList intents={response.intents} />
            </div>
          ) : (
            <Trace>
              <OutcomeLine icon={<CircleCheck />}>
                <span className="text-foreground">
                  {proposedMessage(response.intents)}
                </span>
              </OutcomeLine>
              <IntentList intents={response.intents} />
            </Trace>
          )}
          {missing === undefined ? null : <ProblemLine>{missing}</ProblemLine>}
        </section>
      )
    case "empty":
      return (
        <OutcomeLine icon={<Info />}>
          eido found nothing to do in that.
        </OutcomeLine>
      )
    case "needs_connector":
      return (
        <ChoiceSuggestions
          name="Choose a mail account"
          question="Which mail account?"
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
        <ProblemLine>Couldn&apos;t send the request. Try again.</ProblemLine>
      ) : (
        <ChoiceSuggestions
          name={target.name}
          question={target.question}
          options={response.choice.options}
          onChoose={(value) => onChoose(target.pick(value))}
        />
      )
    }
    case "rejected":
      return (
        <ProblemLine>
          eido couldn&apos;t turn that into an action. Say it another way.
        </ProblemLine>
      )
    case "refused":
      return <ProblemLine>{refusedMessage(response.reason)}</ProblemLine>
  }
}

/** Hears every reply core gave to a request, with the request it answers. */
export type OnProposed = (
  request: string,
  response: CoreApiProposalResponse
) => void

/**
 * Sends requests to core and holds the reply. `first` is a request made elsewhere and, when core
 * answered it, its reply. A session that ended goes to unlock.
 */
export function useProposalRequest(
  onAnswered: OnProposed,
  first?: { request: string; response?: CoreApiProposalResponse }
): {
  state: RequestState
  submit: (text: string, pick?: ProposalPicks) => void
  /** Proposes the last request as a to-do, word for word, without the model. */
  keepAsTodo: () => void
} {
  const [state, setState] = React.useState<RequestState>(
    first?.response === undefined
      ? { status: "idle" }
      : {
          status: "done",
          outcome: { status: "answered", response: first.response },
        }
  )
  const lock = React.useRef(false)
  const pending = React.useRef<AbortController | null>(null)
  // The request core asked about, and what the owner picked so far: a pick answers that request,
  // whatever was asked since, and a request core asks about twice keeps its earlier picks.
  const asked = React.useRef(first?.request ?? "")
  const picked = React.useRef<ProposalPicks>({})
  React.useEffect(() => () => pending.current?.abort(), [])

  function submit(text: string, pick?: ProposalPicks) {
    const request = pick === undefined ? text.trim() : asked.current
    if (lock.current || request === "") return
    asked.current = request
    picked.current = pick === undefined ? {} : { ...picked.current, ...pick }
    void run(request, (signal) =>
      requestProposals(request, signal, picked.current)
    )
  }

  async function run(
    request: string,
    send: (signal: AbortSignal) => Promise<ProposeResult>
  ) {
    if (lock.current || request === "") return
    lock.current = true
    const controller = new AbortController()
    pending.current = controller
    setState({ status: "proposing" })
    const result = await send(controller.signal)
    lock.current = false
    if (controller.signal.aborted) return
    if (result.status === "unauthenticated") {
      goToUnlock()
      return
    }
    setState({ status: "done", outcome: result })
    if (result.status === "answered") onAnswered(request, result.response)
  }

  return {
    state,
    submit,
    keepAsTodo: () =>
      void run(asked.current, (signal) => proposeTodo(asked.current, signal)),
  }
}

/** What a request in the chat came to, with core's question about where it goes when it has one. */
export function ProposalReply({
  request,
  response,
  onProposed,
}: {
  request: string
  response: CoreApiProposalResponse
  onProposed: OnProposed
}) {
  const { state, submit, keepAsTodo } = useProposalRequest(onProposed, {
    request,
    response,
  })
  return (
    <RequestOutcomeView
      state={state}
      onChoose={(pick) => submit(request, pick)}
      onKeepAsTodo={keepAsTodo}
    />
  )
}

/** Offers the owner's words as a to-do, for when no model could read them. */
export function KeepAsTodo({
  request,
  onProposed,
}: {
  request: string
  onProposed: OnProposed
}) {
  const { state, submit, keepAsTodo } = useProposalRequest(onProposed, {
    request,
  })
  return state.status === "idle" ? (
    <KeepAsTodoButton onClick={keepAsTodo} />
  ) : (
    <RequestOutcomeView
      state={state}
      onChoose={(pick) => submit(request, pick)}
      onKeepAsTodo={keepAsTodo}
    />
  )
}

/** The request on its way, then what it came to. */
export function RequestOutcomeView({
  state,
  onChoose,
  onKeepAsTodo,
}: {
  state: RequestState
  /** Sends the request again with the mail connector, calendar or list the owner picked. */
  onChoose: (pick: ProposalPicks) => void
  /** Proposes the request as a Things to-do, word for word, without the model. */
  onKeepAsTodo: () => void
}) {
  if (state.status === "idle") return null
  return state.status === "proposing" ? (
    <RunningLine label="Proposing…" />
  ) : (
    <Outcome
      outcome={state.outcome}
      onChoose={onChoose}
      onKeepAsTodo={onKeepAsTodo}
    />
  )
}
