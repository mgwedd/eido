"use client"

import * as React from "react"
import Link from "next/link"
import {
  ArrowUp,
  CircleAlert,
  CircleCheck,
  Search,
  Settings2,
  SlidersHorizontal,
  WifiOff,
} from "lucide-react"
import type {
  AccessConfirm,
  AskSettingsProposal,
  GateFileRootsRequest,
} from "@eido/schemas"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Field, FieldGroup, FieldLabel } from "@eido/ui/components/field"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@eido/ui/components/input-group"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemFooter,
  ItemMedia,
  ItemTitle,
} from "@eido/ui/components/item"
import { Kbd } from "@eido/ui/components/kbd"
import { Message, MessageContent } from "@eido/ui/components/message"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@eido/ui/components/message-scroller"
import {
  Trace,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@eido/ui/components/trace"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { LeaningsView } from "@/components/ask-leanings"
import { AskSearchView } from "@/components/ask-search"
import { AskReply, QuestionBubble } from "@/components/ask-turn"
import {
  ArchivedNotice,
  StoredTranscript,
  ThreadBar,
  ThreadRail,
  ThreadScope,
  TranscriptError,
  TranscriptLoading,
  type ThreadsProps,
  type TranscriptState,
} from "@/components/ask-threads"
import { useMailSignalCounts } from "@/components/mail-signals"
import { RunningLine } from "@/components/trace-lines"
import { useReachability } from "@/components/reachability"
import { useRetryOnReturn } from "@/hooks/use-refresh-on-return"
import {
  ASK_ROUTE,
  isSearchRoute,
  parseRoute,
  routeUrl,
  type AskRoute,
} from "@/lib/ask-search"
import { RetryRequest } from "@/components/retry-request"
import {
  checkDropped,
  DROPPED_CHECK_MS,
  type DroppedCheck,
} from "@/lib/ask-dropped"
import { takeAskSeed } from "@/lib/ask-seed"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { ASK_INPUT_ID, consumeAskFocus } from "@/lib/shortcuts"
import {
  actionableFollowUps,
  loadAnswer,
  screenState,
  submitFollowUp,
  MODEL_DOWN_TEXT,
  type AskState,
  type AskTurn,
  type PendingAsk,
  type ProposalLoad,
} from "@/lib/ask"
import {
  outcomeMessage,
  signedOnCard,
  proposalStrength,
  signProposal,
  type SettingsProposalState,
} from "@/lib/ask-settings"
import {
  buildThreads,
  loadThreads,
  loadTranscript,
  MAIN_THREAD,
  MAIN_THREAD_ID,
  noMatchLabel,
  type Thread,
  type TranscriptLoad,
} from "@/lib/ask-threads"
import { REVIEW_EDITED_URL, saveDraft } from "@/lib/file-roots-draft"
import { saveTextDraft, useTextDraft } from "@/lib/text-draft"

export type { AskState }
export type ProposalState = ProposalLoad | { status: "proposing" }

/** Hands the proposed folder list to the review page, which shows what the Mac finds before signing. */
function ReviewFoldersLink({ request }: { request: GateFileRootsRequest }) {
  return (
    <Link
      href={REVIEW_EDITED_URL}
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

/**
 * How this change is confirmed; undefined until the setting in force was read. A change the gate
 * says opens something after all takes the passkey.
 */
function useProposalStrength(
  ceremony: AskSettingsProposal["ceremony"],
  state: SettingsProposalState | undefined
): AccessConfirm | undefined {
  const [strength, setStrength] = React.useState<AccessConfirm>()
  React.useEffect(() => {
    if (!signedOnCard(ceremony)) return
    const controller = new AbortController()
    void proposalStrength(ceremony, controller.signal).then(
      setStrength,
      // Aborted on unmount; nothing to show.
      () => undefined
    )
    return () => controller.abort()
  }, [ceremony])
  return state?.status === "opens" ? "passkey" : strength
}

/** A settings change waiting for the owner: a confirmation until it is signed, then a line that says so. */
function SettingsConfirmation({
  proposal,
  state,
  busy,
  onSign,
}: {
  proposal: AskSettingsProposal
  state: SettingsProposalState | undefined
  busy: boolean
  onSign: (strength: AccessConfirm) => void
}) {
  const { ceremony } = proposal
  const strength = useProposalStrength(ceremony, state)
  const ended =
    state === undefined || state.status === "signing"
      ? undefined
      : outcomeMessage(state)
  if ((state?.status === "saved" || state?.status === "closed") && ended)
    return (
      <Trace>
        <TraceLine className="items-start">
          <TraceIcon className="mt-0.5">
            <CircleCheck />
          </TraceIcon>
          <span className="flex min-w-0 flex-wrap gap-x-2">
            <TraceTitle role={ended.role} className="text-foreground">
              {ended.text}
            </TraceTitle>
            <TraceDescription className="min-w-0 shrink text-muted-foreground">
              {proposal.what}: {proposal.to}
            </TraceDescription>
          </span>
        </TraceLine>
      </Trace>
    )
  return (
    <Item variant="outline" className="items-start">
      <ItemMedia variant="icon">
        <Settings2 aria-hidden />
      </ItemMedia>
      <ItemContent className="min-w-0 basis-48 gap-2">
        <ItemTitle className="line-clamp-none flex-wrap">
          <h3 className="min-w-0 break-words">{proposal.what}</h3>
          <Badge variant="secondary">Proposed</Badge>
        </ItemTitle>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">From</dt>
          <dd className="break-words">{proposal.from}</dd>
          <dt className="text-muted-foreground">To</dt>
          <dd className="break-words">{proposal.to}</dd>
          <dt className="text-muted-foreground">Ceremony</dt>
          <dd className="font-mono">{ceremony.purpose}</dd>
        </dl>
      </ItemContent>
      <ItemActions>
        {ceremony.purpose === "manifest.pin" ? (
          <Link href="/connectors" className={LINK}>
            Re-pin on Connectors
          </Link>
        ) : ceremony.target === "file-roots" ? (
          <ReviewFoldersLink request={ceremony.payload} />
        ) : (
          <ConfirmButton
            className="min-h-11"
            strength={strength ?? "passkey"}
            action={strength === "tap" ? "Turn off" : "Sign"}
            disabled={busy || strength === undefined}
            busy={state?.status === "signing"}
            onConfirm={() => onSign(strength ?? "passkey")}
          />
        )}
      </ItemActions>
      {(state?.status === "signing" || ended) && (
        <ItemFooter>
          {ended ? (
            <TraceLine
              role={ended.role}
              status={ended.role === "alert" ? "error" : undefined}
              className="items-start"
            >
              <TraceIcon className="mt-0.5">
                <CircleAlert />
              </TraceIcon>
              <TraceTitle className="whitespace-normal">
                {ended.text}
              </TraceTitle>
            </TraceLine>
          ) : (
            <RunningLine label="Signing…" />
          )}
        </ItemFooter>
      )}
    </Item>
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
              <Link href={proposal.href} className={`${LINK} -my-3`}>
                {proposal.href === "/queue" ? "Open Queue" : "Open Activity"}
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
          <TraceLine role="alert" status="error" className="items-start">
            <TraceIcon className="mt-0.5">
              <CircleAlert />
            </TraceIcon>
            <TraceTitle className="whitespace-normal">
              Could not confirm the proposal. Check Activity before trying
              again.
            </TraceTitle>
          </TraceLine>
          <Link href="/activity" className={LINK}>
            Open Activity
          </Link>
        </>
      )}
    </div>
  )
}

const DROPPED_MESSAGE: Record<Exclude<DroppedCheck, "checking">, string> = {
  unreachable:
    "Connection dropped. Can't reach the Mac to look for the answer.",
  working: "Connection dropped. Eido is still working on this.",
  missing: "Connection dropped. Eido didn't get this question.",
  unanswered: "Connection dropped, and Eido hasn't answered this.",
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
    <Alert role={shown === "working" ? "status" : "alert"}>
      <AlertDescription>
        <p>{DROPPED_MESSAGE[shown]}</p>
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
      </AlertDescription>
    </Alert>
  )
}

const answerId = (index: number) => `answer-${String(index)}`

/** The owner's turn, and the point a new question scrolls to. */
function QuestionRow({ index, question }: { index: number; question: string }) {
  return (
    <MessageScrollerItem messageId={`question-${String(index)}`} scrollAnchor>
      <QuestionBubble question={question} />
    </MessageScrollerItem>
  )
}

export function AskScreen({
  state,
  history = [],
  input,
  proposals,
  settings = {},
  busy,
  offline = false,
  inputRef,
  onInput,
  onSubmit,
  onRetry,
  onCheck,
  onCancel,
  onPropose,
  onSign,
  onOpenSearch,
  onOpenLeanings,
  threads,
  keyboardInset = 0,
  retry,
}: {
  /** The latest turn: idle, in flight, failed, dropped, or answered. */
  state: AskState
  /** The turns before the latest one, oldest first. They are read only. */
  history?: readonly AskTurn[]
  input: string
  proposals: Readonly<Record<number, ProposalState>>
  /** The settings proposal cards' ceremonies, by index in `result.proposals`. */
  settings?: Readonly<Record<number, SettingsProposalState>>
  busy: boolean
  /** Eido cannot be reached: the question box and Ask are off. */
  offline?: boolean
  keyboardInset?: number
  inputRef?: React.Ref<HTMLTextAreaElement>
  onInput: (text: string) => void
  onSubmit: () => void
  /** Asks the failed or dropped question again. */
  onRetry: () => void
  /** Looks again for the answer to a question whose connection dropped. */
  onCheck: () => void
  onCancel: () => void
  onPropose: (index: number) => void
  onSign: (index: number, strength: AccessConfirm) => void
  onOpenSearch: () => void
  onOpenLeanings: () => void
  /** The threads, the open one and its stored conversation. Without it the screen has no thread controls. */
  threads?: ThreadsProps
  /** The refused request this conversation is about, with its retry. */
  retry?: React.ReactNode
}) {
  const result = state.status === "ready" ? state.result : undefined
  const signalCounts = useMailSignalCounts(
    [
      ...history.map((turn) => turn.result),
      ...(result ? [result] : []),
    ].flatMap((turned) =>
      turned.citations.map((citation) => citation.documentId)
    )
  )
  const stored =
    threads?.transcript.status === "ready" ? threads.transcript.turns : []
  const inTranscript = state.status !== "idle" || stored.length > 0
  const archived = threads?.open.archived === true
  const noMatchFor = (turn: AskTurn["result"], question: string) =>
    threads === undefined
      ? undefined
      : noMatchLabel(turn, question, threads.open)
  const followUps = result ? actionableFollowUps(result) : []
  // The latest turn keeps its place, and so its row, when the next question makes it history.
  const latest = history.length
  return (
    <div className="relative min-h-96 flex-1">
      {/* Out of the flow, so the conversation scrolls inside the page and the header and the question box stay put. */}
      <div
        className={`absolute inset-0 mx-auto flex gap-6 ${threads ? "max-w-5xl" : "max-w-3xl"}`}
      >
        {threads && (
          <ThreadRail
            list={threads.list}
            open={threads.open}
            now={threads.now}
            onSelect={threads.onSelect}
          />
        )}
        <div className="flex max-w-3xl min-w-0 flex-1 flex-col gap-4">
          <header className="flex items-center justify-between gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">Ask Eido</h1>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                className="min-h-11 min-w-11"
                aria-label="Leanings"
                onClick={onOpenLeanings}
              >
                <SlidersHorizontal aria-hidden />
                <span aria-hidden className="hidden md:inline">
                  Leanings
                </span>
              </Button>
              <Button
                variant="outline"
                className="min-h-11 min-w-11"
                aria-label="Search conversations"
                onClick={onOpenSearch}
              >
                <Search aria-hidden />
                <span aria-hidden className="hidden md:inline">
                  Search conversations
                </span>
                <Kbd aria-hidden className="hidden md:inline-flex">
                  ⌘K
                </Kbd>
              </Button>
            </div>
          </header>
          {threads && (
            <>
              <ThreadBar
                list={threads.list}
                open={threads.open}
                now={threads.now}
                onSelect={threads.onSelect}
              />
              {archived && <ArchivedNotice />}
            </>
          )}
          {offline && (
            <Alert>
              <WifiOff aria-hidden />
              <AlertDescription>
                Ask needs a connection to the Mac.
              </AlertDescription>
            </Alert>
          )}
          {threads?.transcript.status === "loading" && <TranscriptLoading />}
          {threads?.transcript.status === "error" && (
            <TranscriptError onRetry={threads.onRetryTranscript} />
          )}
          {!inTranscript &&
            (threads === undefined ||
              threads.transcript.status === "ready") && (
              <p role="status" className="text-muted-foreground">
                Ask about your mail, calendar and files.
              </p>
            )}
          {inTranscript ? (
            <MessageScrollerProvider key={threads?.open.id} autoScroll>
              <MessageScroller className="h-auto flex-1">
                <MessageScrollerViewport>
                  <MessageScrollerContent
                    aria-label="Conversation"
                    aria-busy={state.status === "running"}
                    className="pb-4"
                  >
                    <StoredTranscript turns={stored} />
                    {history.map((turn, index) => (
                      <React.Fragment key={index}>
                        <QuestionRow index={index} question={turn.question} />
                        <MessageScrollerItem messageId={answerId(index)}>
                          <AskReply
                            result={turn.result}
                            signalCounts={signalCounts}
                            noMatch={noMatchFor(turn.result, turn.question)}
                          />
                        </MessageScrollerItem>
                      </React.Fragment>
                    ))}
                    {state.status !== "idle" && (
                      <React.Fragment key={latest}>
                        <QuestionRow index={latest} question={state.question} />
                        <MessageScrollerItem messageId={answerId(latest)}>
                          {state.status === "running" && (
                            <Message>
                              <MessageContent aria-busy="true">
                                <div className="flex items-center justify-between gap-3">
                                  <RunningLine label="Thinking…" />
                                  <Button
                                    variant="ghost"
                                    className="min-h-11"
                                    onClick={onCancel}
                                  >
                                    Cancel
                                  </Button>
                                </div>
                                {state.text && (
                                  // The text is provisional and is replaced by the checked answer, so it is not announced as it grows.
                                  <p
                                    className="text-base leading-relaxed whitespace-pre-wrap text-muted-foreground"
                                    aria-label="Eido's answer so far"
                                    aria-live="off"
                                  >
                                    {state.text}
                                  </p>
                                )}
                              </MessageContent>
                            </Message>
                          )}
                          {state.status === "error" && (
                            <Message>
                              <MessageContent>
                                <Alert variant="destructive">
                                  <AlertDescription>
                                    <p>
                                      {state.reason === "busy"
                                        ? MODEL_DOWN_TEXT
                                        : "Eido couldn't answer this. Try again."}
                                    </p>
                                    <Button
                                      variant="outline"
                                      className="min-h-11 self-start"
                                      onClick={onRetry}
                                    >
                                      Retry
                                    </Button>
                                  </AlertDescription>
                                </Alert>
                              </MessageContent>
                            </Message>
                          )}
                          {state.status === "dropped" && (
                            <Message>
                              <MessageContent>
                                <Dropped
                                  check={state.check}
                                  offline={offline}
                                  onCheck={onCheck}
                                  onAskAgain={onRetry}
                                />
                              </MessageContent>
                            </Message>
                          )}
                          {state.status === "ready" && (
                            <AskReply
                              result={state.result}
                              signalCounts={signalCounts}
                              noMatch={noMatchFor(state.result, state.question)}
                            >
                              {state.result.proposals &&
                                state.result.proposals.length > 0 && (
                                  <section
                                    aria-label="Settings proposals"
                                    className="flex flex-col gap-3"
                                  >
                                    {state.result.proposals.map(
                                      (proposal, index) => (
                                        <SettingsConfirmation
                                          key={index}
                                          proposal={proposal}
                                          state={settings[index]}
                                          busy={busy}
                                          onSign={(strength) =>
                                            onSign(index, strength)
                                          }
                                        />
                                      )
                                    )}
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
                            </AskReply>
                          )}
                        </MessageScrollerItem>
                      </React.Fragment>
                    )}
                    {retry && (
                      <MessageScrollerItem messageId="retry">
                        {retry}
                      </MessageScrollerItem>
                    )}
                  </MessageScrollerContent>
                </MessageScrollerViewport>
                <MessageScrollerButton className="size-11 md:size-8" />
              </MessageScroller>
            </MessageScrollerProvider>
          ) : (
            <div className="flex-1">{retry}</div>
          )}
          <form
            className="mb-(--ask-keyboard-inset)"
            style={
              {
                "--ask-keyboard-inset": `${String(keyboardInset)}px`,
              } as React.CSSProperties
            }
            onSubmit={(event) => {
              event.preventDefault()
              onSubmit()
            }}
          >
            <FieldGroup>
              <Field data-disabled={busy || offline || archived}>
                <FieldLabel className="sr-only" htmlFor={ASK_INPUT_ID}>
                  Ask Eido
                </FieldLabel>
                <InputGroup>
                  <InputGroupTextarea
                    id={ASK_INPUT_ID}
                    ref={inputRef}
                    rows={1}
                    value={input}
                    maxLength={2000}
                    disabled={busy || offline || archived}
                    placeholder="Ask about mail, calendar, files…"
                    enterKeyHint="send"
                    className="max-h-40 min-h-12 p-3 text-base md:text-base"
                    onChange={(event) => onInput(event.target.value)}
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
                    onFocus={(event) =>
                      event.currentTarget.scrollIntoView({ block: "nearest" })
                    }
                  />
                  <InputGroupAddon align="block-end">
                    {threads && <ThreadScope thread={threads.open} />}
                    <InputGroupButton
                      type="submit"
                      variant="default"
                      size="icon-sm"
                      className="ml-auto size-11 rounded-full md:size-8"
                      aria-label="Send question"
                      disabled={
                        busy || offline || archived || input.trim() === ""
                      }
                    >
                      <ArrowUp aria-hidden />
                    </InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
              </Field>
            </FieldGroup>
          </form>
        </div>
      </div>
    </div>
  )
}

const locationListeners = new Set<() => void>()
function subscribeToLocation(listener: () => void): () => void {
  locationListeners.add(listener)
  window.addEventListener("popstate", listener)
  return () => {
    locationListeners.delete(listener)
    window.removeEventListener("popstate", listener)
  }
}
function notifyLocation(): void {
  for (const listener of locationListeners) listener()
}
function currentSearch(): string {
  return window.location.search
}
function serverSearch(): string {
  return ""
}

/** True when the open conversation was pushed from the results, so Back returns to them. */
function openedFromResults(): boolean {
  const state: unknown = window.history.state
  return (
    typeof state === "object" &&
    state !== null &&
    "eidoAskOpened" in state &&
    state.eidoAskOpened === true
  )
}

export function AskView() {
  const { text: input, setText: setInput } = useTextDraft("ask")
  const [keyboardInset, setKeyboardInset] = React.useState(0)
  const [turns, setTurns] = React.useState<readonly AskTurn[]>([])
  const [pending, setPending] = React.useState<PendingAsk>()
  const { history, state } = screenState(turns, pending)
  const offline = useReachability() === "unreachable"
  const running = React.useRef<AbortController>(undefined)
  const [proposals, setProposals] = React.useState<
    Record<number, ProposalState>
  >({})
  const [settings, setSettings] = React.useState<
    Record<number, SettingsProposalState>
  >({})
  const [refused, setRefused] = React.useState<string>()
  const lock = React.useRef(false)
  const controllers = React.useRef(new Set<AbortController>())
  // The seed a rejected proposal left: taken once on mount and kept until it is sent, so the
  // second mount of React Strict Mode finds it again instead of an empty hand-off.
  const seed = React.useRef<ReturnType<typeof takeAskSeed>>(undefined)
  const inputRef = React.useRef<HTMLTextAreaElement>(null)
  const searchInputRef = React.useRef<HTMLInputElement>(null)
  const locationSearch = React.useSyncExternalStore(
    subscribeToLocation,
    currentSearch,
    serverSearch
  )
  const route = React.useMemo(
    () => parseRoute(locationSearch),
    [locationSearch]
  )
  const searching = isSearchRoute(route)
  const [leanings, setLeanings] = React.useState(false)
  // The thread list: undefined until core answers. A failed list leaves the Main thread alone.
  const [threadList, setThreadList] = React.useState<readonly Thread[]>()
  const [threadId, setThreadId] = React.useState(MAIN_THREAD_ID)
  const boundThreadNames = React.useMemo(
    () =>
      new Map(
        (threadList ?? [])
          .filter((thread) => thread.scope !== null)
          .map((thread) => [thread.id, thread.name])
      ),
    [threadList]
  )
  // What core stored for the open thread, with the thread and attempt it answers. Any other
  // attempt reads as loading, so a switch or a retry shows the skeleton without a state reset.
  const [stored, setStored] = React.useState<{
    key: string
    value: TranscriptLoad
  }>()
  const [transcriptAttempt, setTranscriptAttempt] = React.useState(0)
  const transcriptKey = `${threadId}#${String(transcriptAttempt)}`
  const transcript: TranscriptState =
    threadList === undefined || stored?.key !== transcriptKey
      ? { status: "loading" }
      : stored.value
  const wasSearching = React.useRef(false)
  const go = React.useCallback(
    (next: AskRoute, how: "push" | "replace", opened = false) => {
      if (how === "push")
        window.history.pushState(
          opened ? { eidoAskOpened: true } : null,
          "",
          routeUrl(next)
        )
      else window.history.replaceState(window.history.state, "", routeUrl(next))
      notifyLocation()
    },
    []
  )
  const handleRoute = React.useCallback(
    (next: AskRoute, how: "push" | "replace") => go(next, how, how === "push"),
    [go]
  )
  const openSearch = React.useCallback(() => {
    setLeanings(false)
    if (isSearchRoute(parseRoute(window.location.search)))
      searchInputRef.current?.focus()
    else go({ search: "", conversation: null, turn: null }, "push")
  }, [go])
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        openSearch()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [openSearch])
  React.useEffect(() => {
    if (searching && !wasSearching.current) searchInputRef.current?.focus()
    if (!searching && wasSearching.current) inputRef.current?.focus()
    wasSearching.current = searching
  }, [searching])
  React.useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    const update = () =>
      setKeyboardInset(
        Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)
      )
    viewport.addEventListener("resize", update)
    viewport.addEventListener("scroll", update)
    update()
    return () => {
      viewport.removeEventListener("resize", update)
      viewport.removeEventListener("scroll", update)
    }
  }, [])
  const busy =
    state.status === "running" ||
    Object.values(proposals).some((p) => p.status === "proposing") ||
    Object.values(settings).some((s) => s.status === "signing")
  React.useEffect(() => {
    const pending = controllers.current
    return () => {
      for (const controller of pending) controller.abort()
    }
  }, [])
  React.useEffect(() => {
    if (consumeAskFocus()) inputRef.current?.focus()
  }, [])
  // A list that could not be read is asked for again with the conversation.
  const listRead = React.useRef(false)
  React.useEffect(() => {
    if (listRead.current) return
    const controller = new AbortController()
    void loadThreads(controller.signal).then((loaded) => {
      if (controller.signal.aborted) return
      listRead.current = loaded.status === "ready"
      const list = loaded.status === "ready" ? loaded.threads : buildThreads([])
      setThreadList(list)
      // Documents hands over `?thread=<id>`: open it when it exists, else stay on the Main thread.
      const requested = new URLSearchParams(window.location.search).get(
        "thread"
      )
      if (requested !== null && list.some((thread) => thread.id === requested))
        setThreadId(requested)
    })
    return () => controller.abort()
  }, [transcriptAttempt])
  const retryTranscript = () => setTranscriptAttempt((n) => n + 1)
  useRetryOnReturn(transcript.status === "error", retryTranscript)
  React.useEffect(() => {
    if (threadList === undefined) return
    const controller = new AbortController()
    void loadTranscript(threadId, controller.signal).then((value) => {
      if (!controller.signal.aborted) setStored({ key: transcriptKey, value })
    })
    return () => controller.abort()
  }, [threadList, threadId, transcriptKey])
  // The connection of the latest question dropped and core may still answer it: look for the
  // answer now, again when the Mac is reachable, and while the page is open.
  const droppedAt = pending?.status === "dropped" ? pending.askedAt : undefined
  const givenUp =
    pending?.status === "dropped" && pending.check === "unanswered"
  const [checks, setChecks] = React.useState(0)
  const lookForAnswer = React.useEffectEvent(async (signal: AbortSignal) => {
    if (pending?.status !== "dropped") return
    const found = await checkDropped(pending, threadId, signal)
    if (signal.aborted) return
    if (found.status !== "missing" && found.status !== "unreachable")
      saveTextDraft("ask", input)
    if (found.status !== "answered") {
      setPending({ ...pending, check: found.status })
      return
    }
    // Core's copy of the thread holds this session's turns too.
    setStored({
      key: transcriptKey,
      value: { status: "ready", turns: found.turns },
    })
    setTurns([])
    setPending(undefined)
  })
  React.useEffect(() => {
    if (droppedAt === undefined || offline) return
    const controller = new AbortController()
    const look = () => void lookForAnswer(controller.signal)
    look()
    const timer = givenUp ? undefined : setInterval(look, DROPPED_CHECK_MS)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [droppedAt, offline, givenUp, checks])
  const submitSeed = React.useEffectEvent((question: string) => {
    void submit(question)
  })
  React.useEffect(() => {
    seed.current ??= takeAskSeed()
    if (seed.current === undefined) return
    const timer = setTimeout(() => {
      const sent = seed.current
      seed.current = undefined
      if (sent === undefined) return
      setRefused(sent.request)
      submitSeed(sent.question)
    }, 0)
    return () => clearTimeout(timer)
  }, [])
  React.useEffect(() => {
    if (state.status === "ready" || state.status === "error")
      inputRef.current?.focus()
  }, [state.status])

  async function submit(question: string) {
    if (lock.current || offline || question.trim() === "") return
    lock.current = true
    const asked = question.trim()
    const askedAt = Date.now()
    const controller = new AbortController()
    controllers.current.add(controller)
    running.current = controller
    setProposals({})
    setSettings({})
    // Asking an earlier question again leaves what is being typed.
    setInput(question === input ? "" : input)
    setPending({ status: "running", question: asked })
    let streamed = ""
    const loaded = await loadAnswer(
      question,
      controller.signal,
      (delta) => {
        if (controller.signal.aborted) return
        streamed += delta
        setPending({ status: "running", question: asked, text: streamed })
      },
      threadId
    )
    controllers.current.delete(controller)
    running.current = undefined
    lock.current = false
    if (controller.signal.aborted) return
    if (loaded.status === "ready") {
      setTurns((previous) => [
        ...previous,
        { question: asked, result: loaded.value },
      ])
      setPending(undefined)
    } else if (loaded.reason === "unauthenticated") {
      window.location.replace(
        expiredUnlockUrl(window.location.pathname + window.location.search)
      )
    } else if (loaded.reason === "network") {
      // Kept for a reload until core is known to have it; the box itself stays empty.
      saveTextDraft("ask", asked)
      setPending({
        status: "dropped",
        question: asked,
        askedAt,
        check: "checking",
      })
    } else
      setPending({ status: "error", question: asked, reason: loaded.reason })
  }
  /** Stops the turn in flight and puts its question back in the box, so nothing typed is lost. */
  function cancel() {
    if (pending?.status !== "running") return
    running.current?.abort()
    if (running.current !== undefined)
      controllers.current.delete(running.current)
    running.current = undefined
    lock.current = false
    setInput(pending.question)
    setPending(undefined)
  }
  /** Opens another thread: the turn in flight stops, and the session starts over on that thread. */
  function selectThread(id: string) {
    if (id === threadId) return
    for (const controller of controllers.current) controller.abort()
    controllers.current.clear()
    running.current = undefined
    lock.current = false
    setTurns([])
    setPending(undefined)
    setProposals({})
    setSettings({})
    setInput("")
    setRefused(undefined)
    setThreadId(id)
  }
  async function propose(index: number) {
    if (
      lock.current ||
      state.status !== "ready" ||
      proposals[index] !== undefined
    )
      return
    const followUp = actionableFollowUps(state.result)[index]
    if (followUp === undefined) return
    lock.current = true
    const controller = new AbortController()
    controllers.current.add(controller)
    setProposals((previous) => ({
      ...previous,
      [index]: { status: "proposing" },
    }))
    const loaded = await submitFollowUp(followUp.intent, controller.signal)
    controllers.current.delete(controller)
    lock.current = false
    if (controller.signal.aborted) return
    setProposals((previous) => ({ ...previous, [index]: loaded }))
  }
  async function sign(index: number, strength: AccessConfirm) {
    if (lock.current || state.status !== "ready") return
    const ceremony = state.result.proposals?.[index]?.ceremony
    if (
      ceremony === undefined ||
      !signedOnCard(ceremony) ||
      settings[index]?.status === "saved" ||
      settings[index]?.status === "closed"
    )
      return
    lock.current = true
    setSettings((previous) => ({ ...previous, [index]: { status: "signing" } }))
    const outcome = await signProposal(ceremony, strength)
    lock.current = false
    setSettings((previous) => ({ ...previous, [index]: outcome }))
  }
  if (searching)
    return (
      <AskSearchView
        route={route}
        threadNames={boundThreadNames}
        inputRef={searchInputRef}
        onRoute={handleRoute}
        onClose={() => go(ASK_ROUTE, "push")}
        onBackToResults={() => {
          if (openedFromResults()) window.history.back()
          else go({ ...route, conversation: null, turn: null }, "replace")
        }}
        onNewQuestion={() => {
          setInput("")
          go(ASK_ROUTE, "push")
        }}
      />
    )
  const shownThreads = threadList ?? [MAIN_THREAD]
  const openThreads: ThreadsProps = {
    list: shownThreads,
    open: shownThreads.find((thread) => thread.id === threadId) ?? MAIN_THREAD,
    transcript,
    onSelect: selectThread,
    onRetryTranscript: retryTranscript,
  }
  if (leanings) return <LeaningsView onBack={() => setLeanings(false)} />
  return (
    <AskScreen
      state={state}
      history={history}
      offline={offline}
      input={input}
      proposals={proposals}
      settings={settings}
      busy={busy}
      inputRef={inputRef}
      keyboardInset={keyboardInset}
      onInput={setInput}
      onSubmit={() => {
        void submit(input)
      }}
      onRetry={() => {
        if (state.status === "error" || state.status === "dropped")
          void submit(state.question)
      }}
      onCheck={() => {
        if (pending?.status !== "dropped") return
        setPending({ ...pending, check: "checking" })
        setChecks((n) => n + 1)
      }}
      onCancel={cancel}
      onPropose={(index) => {
        void propose(index)
      }}
      onSign={(index, strength) => {
        void sign(index, strength)
      }}
      onOpenSearch={openSearch}
      onOpenLeanings={() => setLeanings(true)}
      threads={openThreads}
      retry={
        refused === undefined ? undefined : <RetryRequest request={refused} />
      }
    />
  )
}
