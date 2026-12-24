"use client"

import * as React from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import {
  CircleCheck,
  CircleHelp,
  CircleSlash,
  Hourglass,
  Info,
  TriangleAlert,
} from "lucide-react"
import type { CoreApiProposalResponse } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Field, FieldLabel } from "@eido/ui/components/field"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupTextarea,
} from "@eido/ui/components/input-group"
import { Trace, TraceIcon, TraceLine } from "@eido/ui/components/trace"
import { useRefreshQueueCount } from "@/components/queue-count"
import { OutcomeLine, RunningLine } from "@/components/trace-lines"
import { MODEL_DOWN_TEXT, UNCONFIRMED_TEXT } from "@/lib/ask"
import { rejectionSeed, setAskSeed } from "@/lib/ask-seed"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { useTextDraft } from "@/lib/text-draft"
import {
  proposalOutcome,
  proposedMessage,
  proposeTodo,
  REQUEST_MAX_LENGTH,
  requestProposals,
  type ProposalPicks,
  type ProposeResult,
} from "@/lib/proposals"
import { describeKind } from "@/lib/today"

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
            href={intent.activityHref}
            aria-label={`Open action ${String(index + 1)} in Activity`}
            className="-my-2.5 inline-flex min-h-11 shrink-0 items-center text-sm underline underline-offset-4"
          >
            Activity
          </Link>
        </li>
      ))}
    </ul>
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
      <OutcomeLine role="status" icon={<CircleHelp />}>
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

/**
 * Whether the request came to nothing though Eido can be reached: the model is down, gave no usable
 * reply or found nothing to do. The owner's words can still be kept as a to-do.
 */
function canKeepAsTodo(outcome: RequestOutcome): boolean {
  if (outcome.status === "unreachable" || outcome.status === "unconfirmed")
    return false
  if (outcome.status !== "answered") return true
  return ["empty", "rejected", "refused"].includes(outcome.response.status)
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
        <Button
          type="button"
          variant="outline"
          className="min-h-11 self-start"
          onClick={onKeepAsTodo}
        >
          Add it to Things as written
        </Button>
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
      <OutcomeLine role="alert" icon={<TriangleAlert />}>
        Can&apos;t reach Eido on the Mac. Nothing was proposed.
      </OutcomeLine>
    )
  if (outcome.status === "unconfirmed")
    return (
      <OutcomeLine role="alert" icon={<TriangleAlert />}>
        {UNCONFIRMED_TEXT}
      </OutcomeLine>
    )
  if (outcome.status === "model_down")
    return (
      <OutcomeLine role="alert" icon={<TriangleAlert />}>
        {MODEL_DOWN_TEXT} Nothing was proposed.
      </OutcomeLine>
    )
  if (outcome.status === "limited")
    return (
      <OutcomeLine role="alert" icon={<TriangleAlert />}>
        Eido has taken all the requests it can this hour. Nothing was proposed.
        Try again later.
      </OutcomeLine>
    )
  if (outcome.status === "error")
    return (
      <OutcomeLine role="alert" icon={<TriangleAlert />}>
        Couldn&apos;t send the request. Try again.
      </OutcomeLine>
    )
  const { response } = outcome
  switch (response.status) {
    case "proposed":
      return (
        <section aria-label="Proposals">
          <Trace>
            <OutcomeLine role="status" icon={<CircleCheck />}>
              <span className="text-foreground">
                {proposedMessage(response.intents)}
              </span>
            </OutcomeLine>
            <IntentList intents={response.intents} />
          </Trace>
        </section>
      )
    case "empty":
      return (
        <OutcomeLine role="status" icon={<Info />}>
          Nothing to do. Eido found no action in that request.
        </OutcomeLine>
      )
    case "needs_connector":
      return (
        <ChoiceSuggestions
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
        <OutcomeLine role="alert" icon={<TriangleAlert />}>
          Couldn&apos;t send the request. Try again.
        </OutcomeLine>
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
        <OutcomeLine role="alert" icon={<TriangleAlert />}>
          Eido couldn&apos;t turn that into an action. Try rewording it.
        </OutcomeLine>
      )
    case "refused":
      return (
        <OutcomeLine role="alert" icon={<TriangleAlert />}>
          {refusedMessage(response.reason)}
        </OutcomeLine>
      )
  }
}

/** The request box: a prompt input with its counter and Propose, and the reply under it. */
export function RequestScreen({
  state,
  text,
  onText,
  onSubmit,
  onChoose,
  onKeepAsTodo,
}: {
  state: RequestState
  text: string
  onText: (text: string) => void
  onSubmit: () => void
  /** Sends the request again with the mail connector, calendar or list the owner picked. */
  onChoose: (pick: ProposalPicks) => void
  /** Proposes the request as a Things to-do, word for word, without the model. */
  onKeepAsTodo: () => void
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
        <Field>
          <FieldLabel htmlFor={REQUEST_INPUT_ID}>
            Ask Eido to do something
          </FieldLabel>
          <InputGroup>
            <InputGroupTextarea
              id={REQUEST_INPUT_ID}
              rows={2}
              maxLength={REQUEST_MAX_LENGTH}
              value={text}
              readOnly={busy}
              aria-busy={busy}
              enterKeyHint="send"
              className="max-h-40 min-h-16 p-3 text-base md:text-base"
              onChange={(event) => onText(event.target.value)}
              onKeyDown={(event) => {
                // Shift+Enter starts a new line, and Enter while an input method composes only picks a word.
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault()
                  event.currentTarget.form?.requestSubmit()
                }
              }}
            />
            <InputGroupAddon align="block-end">
              <InputGroupText className="font-mono text-xs tabular-nums">
                {`${String(text.length)} / ${String(REQUEST_MAX_LENGTH)}`}
              </InputGroupText>
              <InputGroupButton
                type="submit"
                variant="default"
                size="sm"
                className="ml-auto min-h-11 md:min-h-8"
                disabled={busy || text.trim() === ""}
              >
                {busy ? "Proposing…" : "Propose"}
              </InputGroupButton>
            </InputGroupAddon>
          </InputGroup>
        </Field>
      </form>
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
 * Sends requests to core and holds the reply. `onAnswered` runs for every reply core gave, with
 * the request it answers. A session that ended goes to unlock.
 */
export function useProposalRequest(
  onAnswered: (request: string, response: CoreApiProposalResponse) => void
): {
  state: RequestState
  submit: (text: string, pick?: ProposalPicks) => void
  /** Proposes the last request as a to-do, word for word, without the model. */
  keepAsTodo: () => void
} {
  const [state, setState] = React.useState<RequestState>({ status: "idle" })
  const lock = React.useRef(false)
  const pending = React.useRef<AbortController | null>(null)
  // The request core asked about, and what the owner picked so far: a pick answers that request,
  // not what the box holds now, and a request core asks about twice keeps its earlier picks.
  const asked = React.useRef("")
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
      window.location.replace(
        expiredUnlockUrl(window.location.pathname + window.location.search)
      )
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

/**
 * Sends the request to core. After a proposal, `onProposed` lets the queue below reload, at the
 * first proposal that waits when there is one, and the nav count recounts.
 */
export function RequestBox({
  onProposed,
}: {
  onProposed: (waitingId?: string) => void
}) {
  const refreshQueueCount = useRefreshQueueCount()
  const router = useRouter()
  const { text, setText, sent, keep } = useTextDraft("request")
  const { state, submit, keepAsTodo } = useProposalRequest(
    (request, response) => {
      if (response.status !== "proposed") return
      setText("")
      onProposed(
        response.intents.find((intent) => intent.state === "pending")?.intentId
      )
      refreshQueueCount()
      // The gate refused every intent: Ask explains why. Anything else stays here.
      const seed = rejectionSeed(request, response)
      if (seed === undefined) return
      setAskSeed(seed)
      router.push("/ask")
    }
  )

  // A reply that left the request in the box keeps it: a failure, a question or a refusal.
  const keepText = React.useEffectEvent(keep)
  React.useEffect(() => {
    if (state.status === "done") keepText()
  }, [state])

  return (
    <RequestScreen
      state={state}
      text={text}
      onText={setText}
      onSubmit={() => {
        sent()
        submit(text)
      }}
      onChoose={(pick) => {
        sent()
        submit(text, pick)
      }}
      onKeepAsTodo={() => {
        sent()
        keepAsTodo()
      }}
    />
  )
}
