"use client"

import * as React from "react"
import Link from "next/link"
import {
  Calendar,
  CircleCheck,
  FileText,
  Mail,
  type LucideIcon,
} from "lucide-react"
import type {
  AccessConfirm,
  AskSettingsProposal,
  CoreApiRoutineDraft,
  GateFileRootsRequest,
} from "@eido/schemas"
import { Button, buttonVariants } from "@eido/ui/components/button"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemFooter,
  ItemMedia,
  ItemTitle,
} from "@eido/ui/components/item"
import { Message, MessageContent } from "@eido/ui/components/message"
import {
  Trace,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@eido/ui/components/trace"
import { ChangeRows } from "@/components/access/access-bar"
import { AskReply, MemoryNote, PlainReply } from "@/components/ask-turn"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { Remembered } from "@/components/memories/remembered"
import {
  KeepAsTodo,
  ProposalReply,
  type OnProposed,
} from "@/components/request-box"
import { CARD_BOX, CardBody } from "@/components/thing-card"
import { ReadProblem } from "@/components/day-section"
import { UNREACHABLE } from "@/components/settings-parts"
import { Dot, type Mark } from "@/components/things/marks"
import { OutcomeLine, ProblemLine, RunningLine } from "@/components/trace-lines"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import {
  actionableFollowUps,
  MODEL_DOWN_TEXT,
  UNCONFIRMED_TEXT,
  type AskState,
  type ProposalLoad,
} from "@/lib/ask"
import type { DroppedCheck } from "@/lib/ask-dropped"
import {
  outcomeMessage,
  proposalChange,
  signedOnCard,
  type CardCeremony,
  type ProposalChange,
  type SettingsProposalState,
  type ToolLimitOutcome,
} from "@/lib/ask-settings"
import type { FoundItem } from "@/lib/ask-stream"
import type { TurnState } from "@/lib/chat-log"
import { formatSourceLabel } from "@/lib/documents"
import { saveDraft } from "@/lib/file-roots-draft"
import type { SettingChange } from "@/lib/settings-changes"
import { thingHref, thingOf } from "@/lib/things"

export type ProposalState = ProposalLoad | { status: "proposing" }

/** Hands the proposed folder list to the review page, which shows what the Mac finds before signing. */
function ReviewFoldersLink({ request }: { request: GateFileRootsRequest }) {
  return (
    <Link
      href={thingHref("folders-review", { list: "edited" }, { full: true })}
      onClick={() => {
        saveDraft(request)
      }}
      className="inline-flex min-h-11 items-center underline underline-offset-4"
    >
      Review and sign
    </Link>
  )
}

const LINK = "inline-flex min-h-11 items-center underline underline-offset-4"

const isDone = (
  state: SettingsProposalState | undefined
): state is Extract<ToolLimitOutcome, { status: "saved" | "closed" }> =>
  state?.status === "saved" || state?.status === "closed"

/**
 * What the card's change does to the setting in force: undefined until that was read, then read
 * again after anything that may have changed it. While the change is on its way and once it is
 * made, what the owner confirmed stays.
 */
function useProposalChange(
  ceremony: CardCeremony,
  state: SettingsProposalState | undefined
) {
  const [change, setChange] = React.useState<ProposalChange>()
  const [attempt, setAttempt] = React.useState(0)
  const held = state?.status === "signing" || isDone(state)
  const readAgain = () => setAttempt((n) => n + 1)
  useSettingsChanged(readAgain)
  useRefreshOnReturn(readAgain, { paused: held })
  React.useEffect(() => {
    if (held) return
    const controller = new AbortController()
    void proposalChange(ceremony, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setChange(next)
      },
      // Aborted on unmount; nothing to show.
      () => undefined
    )
    return () => controller.abort()
  }, [ceremony, held, attempt])
  return { change, readAgain }
}

function Proposal({
  title,
  mark = "waits",
  action,
  footer,
  children,
}: {
  title: string
  mark?: Mark
  action?: React.ReactNode
  footer?: React.ReactNode
  children?: React.ReactNode
}) {
  return (
    <Item variant="outline" className="items-start">
      <ItemMedia className="mt-1">
        <Dot mark={mark} />
      </ItemMedia>
      <ItemContent className="min-w-0 basis-48 gap-2">
        <ItemTitle className="line-clamp-none">
          <h3 className="min-w-0 break-words">{title}</h3>
        </ItemTitle>
        {children}
      </ItemContent>
      {action && <ItemActions>{action}</ItemActions>}
      {footer && <ItemFooter>{footer}</ItemFooter>}
    </Item>
  )
}

const CEREMONY_TITLES: Readonly<Record<CardCeremony["target"], string>> = {
  "settings-tools": "Settings tools",
}

/** What confirming the change came to, when it did not save it. */
function endedLine(
  state: SettingsProposalState | undefined,
  changes: readonly SettingChange[]
) {
  if (state === undefined || state.status === "signing") return undefined
  const { role, text } = outcomeMessage(state)
  if (state.status === "opens")
    return (
      <ProblemLine>
        {`This opens something, so it needs your passkey: ${changes.map(({ name }) => name).join(", ")}. Nothing changed.`}
      </ProblemLine>
    )
  return role === "alert" ? (
    <ProblemLine>{text}</ProblemLine>
  ) : (
    <OutcomeLine>{text}</OutcomeLine>
  )
}

/**
 * A settings change this card signs: a confirmation until it is made, then a line that says so.
 * Its words come from the list to sign and the one in force, never from core, and nothing can be
 * confirmed while either is not known or the one in force is not the one the change was made from.
 */
function SettingsConfirmation({
  ceremony,
  state,
  busy,
  onSign,
}: {
  ceremony: CardCeremony
  state: SettingsProposalState | undefined
  busy: boolean
  onSign: (strength: AccessConfirm) => void
}) {
  const { change, readAgain } = useProposalChange(ceremony, state)
  const title = CEREMONY_TITLES[ceremony.target]
  const changes = change?.status === "ready" ? change.changes : []
  const signing = state?.status === "signing"
  if (isDone(state))
    return (
      <Trace>
        <TraceLine className="items-start">
          <TraceIcon className="mt-0.5">
            <CircleCheck />
          </TraceIcon>
          <span className="flex min-w-0 flex-col gap-y-1">
            <TraceTitle role="status" className="text-foreground">
              {outcomeMessage(state).text}
            </TraceTitle>
            <div className="text-muted-foreground">
              <ChangeRows rows={changes} />
            </div>
          </span>
        </TraceLine>
      </Trace>
    )
  if (state?.status === "stale" || change?.status === "stale")
    return (
      <Proposal title={title} mark="stopped">
        <ProblemLine>This setting changed since. Ask again.</ProblemLine>
      </Proposal>
    )
  switch (change?.status) {
    case undefined:
      return (
        <Proposal title={title}>
          <RunningLine label={signing ? "Signing…" : "Reading the setting…"} />
        </Proposal>
      )
    case "same":
      return (
        <Proposal title={title} mark="so">
          <OutcomeLine icon={<CircleCheck />}>It is so already.</OutcomeLine>
        </Proposal>
      )
    case "unread":
      return (
        <Proposal title={title}>
          <ReadProblem
            text={
              change.outcome.status === "expired"
                ? outcomeMessage(change.outcome).text
                : change.outcome.status === "unreachable"
                  ? UNREACHABLE
                  : "This setting could not be read."
            }
            onRetry={readAgain}
          />
        </Proposal>
      )
    case "ready": {
      const strength = state?.status === "opens" ? "passkey" : change.strength
      return (
        <Proposal
          title={title}
          action={
            <ConfirmButton
              className="min-h-11"
              strength={strength}
              action={strength === "tap" ? "Turn off" : "Sign"}
              disabled={busy}
              busy={signing}
              onConfirm={() => onSign(strength)}
            />
          }
          footer={
            signing ? (
              <RunningLine
                label={strength === "tap" ? "Saving…" : "Signing…"}
              />
            ) : (
              endedLine(state, changes)
            )
          }
        >
          <ChangeRows rows={changes} />
        </Proposal>
      )
    }
  }
}

/** A settings change that is reviewed and signed where that setting lives. */
function ProposalElsewhere({
  proposal: { what, from, to },
  ceremony,
}: {
  proposal: AskSettingsProposal
  ceremony: Exclude<AskSettingsProposal["ceremony"], CardCeremony>
}) {
  return (
    <Proposal
      title={what}
      action={
        ceremony.purpose === "manifest.pin" ? (
          <Link
            href={thingHref("connections", { connector: ceremony.target })}
            className={LINK}
          >
            Review in {thingOf("connections").title}
          </Link>
        ) : (
          <ReviewFoldersLink request={ceremony.payload} />
        )
      }
    >
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">From</dt>
        <dd className="break-words">{from}</dd>
        <dt className="text-muted-foreground">To</dt>
        <dd className="break-words">{to}</dd>
      </dl>
    </Proposal>
  )
}

/** One suggested next step: a press proposes it, and the button gives way to where it went. */
function FollowUp({
  label,
  proposal,
  busy,
  onPropose,
}: {
  label: string
  proposal: ProposalState | undefined
  busy: boolean
  onPropose: () => void
}) {
  if (proposal?.status === "proposed")
    return (
      <Trace>
        <TraceLine className="items-start">
          <TraceIcon className="mt-0.5">
            <CircleCheck />
          </TraceIcon>
          <span className="flex min-w-0 flex-wrap gap-x-2">
            <TraceTitle className="whitespace-normal">{label}</TraceTitle>
            <span role="status" className="text-foreground">
              Proposed{" "}
              <Link
                href={thingHref(proposal.opens)}
                className={`${LINK} -my-3`}
              >
                {thingOf(proposal.opens).title}
              </Link>
            </span>
          </span>
        </TraceLine>
      </Trace>
    )
  return (
    <div className="flex max-w-full flex-col items-start gap-2">
      <Button
        variant="outline"
        className="h-auto min-h-11 max-w-full text-left whitespace-normal"
        disabled={busy || proposal?.status === "error"}
        onClick={onPropose}
      >
        {label}
      </Button>
      {proposal?.status === "proposing" && <RunningLine label="Proposing…" />}
      {proposal?.status === "error" && (
        <>
          <ProblemLine>
            Not sure this went through. Check before you ask again.
          </ProblemLine>
          <Link href={thingHref("done")} className={LINK}>
            {thingOf("done").title}
          </Link>
        </>
      )}
    </div>
  )
}

const DROPPED_MESSAGE: Record<Exclude<DroppedCheck, "checking">, string> = {
  unreachable:
    "Connection dropped. Can't reach the Mac to look for the answer.",
  working: "Connection dropped. eido is still working on it.",
  missing: "Connection dropped. eido never got this question.",
  unanswered: "Connection dropped. No answer came.",
}

/** A question whose connection dropped: what core has of it, and a way to ask again only when wanted. */
function Dropped({
  check,
  offline,
  onCheck,
  onAskAgain,
}: {
  check: DroppedCheck
  offline: boolean
  onCheck: () => void
  onAskAgain: () => void
}) {
  const shown = offline ? "unreachable" : check
  if (shown === "checking")
    return <RunningLine label="Connection dropped. Looking for the answer…" />
  return (
    <div className="flex flex-col gap-2">
      {shown === "working" ? (
        <OutcomeLine>{DROPPED_MESSAGE[shown]}</OutcomeLine>
      ) : (
        <ProblemLine>{DROPPED_MESSAGE[shown]}</ProblemLine>
      )}
      <div className="flex flex-wrap gap-2">
        {shown !== "missing" && (
          <Button
            variant="outline"
            className="min-h-11"
            disabled={offline}
            onClick={onCheck}
          >
            Check again
          </Button>
        )}
        <Button
          variant="outline"
          className="min-h-11"
          disabled={offline}
          onClick={onAskAgain}
        >
          Ask again
        </Button>
      </div>
    </div>
  )
}

function foundIcon(source: string): LucideIcon {
  if (source === "gmail" || source === "proton") return Mail
  return source === "apple-eventkit" ? Calendar : FileText
}

/** What the search found, there to open before the words about it are written. */
function Found({ items }: { items: readonly FoundItem[] }) {
  return (
    <ul aria-label="Found" className="flex flex-wrap gap-1.5">
      {items.map((item, index) => {
        const Icon = foundIcon(item.source)
        return (
          <li
            key={`${item.documentId}-${String(index)}`}
            className="max-w-full"
          >
            <Link
              href={thingHref("document", { id: item.documentId })}
              className={`${buttonVariants({ variant: "outline" })} min-h-11 max-w-full rounded-full font-normal`}
            >
              <Icon aria-hidden className="text-muted-foreground" />
              <span className="truncate">
                {item.title ?? formatSourceLabel(item.source)}
              </span>
            </Link>
          </li>
        )
      })}
    </ul>
  )
}

function Running({
  text,
  found,
  onCancel,
}: {
  text?: string
  found?: readonly FoundItem[]
  onCancel: () => void
}) {
  return (
    <Message>
      <MessageContent aria-busy="true">
        <div className="flex items-center justify-between gap-3">
          <RunningLine label="Thinking…" />
          <Button variant="ghost" className="min-h-11" onClick={onCancel}>
            Stop
          </Button>
        </div>
        {found !== undefined && <Found items={found} />}
        {text && (
          // The text is provisional and is replaced by the checked answer, so it is not announced as it grows.
          <p
            className="text-base leading-relaxed whitespace-pre-wrap text-muted-foreground"
            aria-label="eido's answer so far"
            aria-live="off"
          >
            {text}
          </p>
        )}
      </MessageContent>
    </Message>
  )
}

const RoutineDraft = React.lazy(() =>
  import("@/components/routines/routine-draft").then((module) => ({
    default: module.RoutineDraft,
  }))
)

/** The routine a sentence comes to. Later answers leave it: what the owner filled in stays. */
function RoutineReply({
  answer,
  draft,
}: {
  answer: string
  draft: CoreApiRoutineDraft
}) {
  return (
    <PlainReply text={answer}>
      <section
        aria-label="Routine"
        // As in any card, what it loads or tries is its own to announce.
        aria-live="off"
        // Its type is a card's, not the smaller one of what stands around an answer.
        className={`@container flex min-w-0 flex-col gap-4 text-base ${CARD_BOX}`}
      >
        <CardBody>
          <RoutineDraft draft={draft} />
        </CardBody>
      </section>
    </PlainReply>
  )
}

/** What the newest answer still offers; an earlier one is read only. */
export type TurnActions = {
  proposals: Readonly<Record<number, ProposalState>>
  /** The settings proposal cards' ceremonies, by index in `result.proposals`. */
  settings: Readonly<Record<number, SettingsProposalState>>
  busy: boolean
  onPropose: (index: number) => void
  onSign: (index: number, strength: AccessConfirm) => void
}

function AnswerActions({
  state,
  actions: { proposals, settings, busy, onPropose, onSign },
}: {
  state: Extract<AskState, { status: "ready" }>
  actions: TurnActions
}) {
  const { result } = state
  const followUps = actionableFollowUps(result)
  return (
    <>
      {result.proposals && result.proposals.length > 0 && (
        <section
          aria-label="Settings proposals"
          className="flex flex-col gap-3"
        >
          {result.proposals.map((proposal, index) => {
            const { ceremony } = proposal
            return signedOnCard(ceremony) ? (
              <SettingsConfirmation
                key={index}
                ceremony={ceremony}
                state={settings[index]}
                busy={busy}
                onSign={(strength) => onSign(index, strength)}
              />
            ) : (
              <ProposalElsewhere
                key={index}
                proposal={proposal}
                ceremony={ceremony}
              />
            )
          })}
        </section>
      )}
      {followUps.length > 0 && (
        <section
          aria-label="Follow-up proposals"
          className="flex flex-wrap items-start gap-2"
        >
          {followUps.map((followUp, index) => (
            <FollowUp
              key={index}
              label={followUp.label}
              proposal={proposals[index]}
              busy={busy}
              onPropose={() => onPropose(index)}
            />
          ))}
        </section>
      )}
    </>
  )
}

/** What eido says to one question, in whatever state the question is. */
export function TurnReply({
  turn,
  offline,
  signalCounts,
  noMatch,
  actions,
  onCancel,
  onRetry,
  onCheck,
  onProposed,
}: {
  turn: TurnState
  offline: boolean
  signalCounts: ReadonlyMap<string, number>
  noMatch?: string
  /** Set for the newest turn only. */
  actions?: TurnActions
  onCancel: () => void
  onRetry: () => void
  onCheck: () => void
  /** Core answered a request made from this reply. */
  onProposed: OnProposed
}) {
  switch (turn.status) {
    case "running":
      return <Running text={turn.text} found={turn.found} onCancel={onCancel} />
    case "stopped":
      return (
        <Message>
          <MessageContent>
            {turn.found !== undefined && <Found items={turn.found} />}
            <p className="text-base leading-relaxed whitespace-pre-wrap text-muted-foreground">
              {turn.text}
            </p>
            <p role="status" className="text-sm">
              Stopped before it was finished.
            </p>
          </MessageContent>
        </Message>
      )
    case "error":
      return (
        <Message>
          <MessageContent>
            {turn.reason === "unconfirmed" ? (
              <ProblemLine>{UNCONFIRMED_TEXT}</ProblemLine>
            ) : (
              <ReadProblem
                text={
                  turn.reason === "busy"
                    ? MODEL_DOWN_TEXT
                    : "eido couldn't answer this."
                }
                onRetry={onRetry}
              />
            )}
            {/* The words may have been a request, and a to-do needs no model. */}
            <KeepAsTodo request={turn.question} onProposed={onProposed} />
          </MessageContent>
        </Message>
      )
    case "dropped":
      return (
        <Message>
          <MessageContent>
            <Dropped
              check={turn.check}
              offline={offline}
              onCheck={onCheck}
              onAskAgain={onRetry}
            />
          </MessageContent>
        </Message>
      )
    case "ready": {
      const {
        answer,
        memoryNote,
        proposalResult,
        remembered,
        route,
        routine,
        status,
      } = turn.result
      if (routine !== undefined)
        return <RoutineReply answer={answer} draft={routine} />
      if (proposalResult !== undefined)
        return (
          <Message>
            <MessageContent className="gap-3">
              <ProposalReply
                request={turn.question}
                response={proposalResult}
                onProposed={onProposed}
              />
              {memoryNote !== undefined && (
                <p className="text-base leading-relaxed whitespace-pre-wrap">
                  <MemoryNote text={memoryNote} />
                </p>
              )}
              <Remembered items={remembered} />
            </MessageContent>
          </Message>
        )
      return (
        <AskReply
          result={turn.result}
          signalCounts={signalCounts}
          noMatch={noMatch}
        >
          <Remembered items={remembered} />
          {route === "propose" && status === "refused" && (
            <KeepAsTodo request={turn.question} onProposed={onProposed} />
          )}
          {actions && <AnswerActions state={turn} actions={actions} />}
        </AskReply>
      )
    }
  }
}
