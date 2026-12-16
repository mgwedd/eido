"use client"

import * as React from "react"
import Link from "next/link"
import {
  ArrowUp,
  Check,
  Search,
  SlidersHorizontal,
  WifiOff,
} from "lucide-react"
import type { AskSettingsProposal, GateFileRootsRequest } from "@eido/schemas"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@eido/ui/components/card"
import { Field, FieldGroup, FieldLabel } from "@eido/ui/components/field"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@eido/ui/components/input-group"
import { Kbd } from "@eido/ui/components/kbd"
import { Skeleton } from "@eido/ui/components/skeleton"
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
import { useReachability } from "@/components/reachability"
import {
  ASK_ROUTE,
  isSearchRoute,
  parseRoute,
  routeUrl,
  type AskRoute,
} from "@/lib/ask-search"
import { RetryRequest } from "@/components/retry-request"
import { takeAskSeed } from "@/lib/ask-seed"
import { ASK_INPUT_ID, consumeAskFocus } from "@/lib/shortcuts"
import {
  actionableFollowUps,
  loadAnswer,
  screenState,
  submitFollowUp,
  type AskState,
  type AskTurn,
  type PendingAsk,
  type ProposalLoad,
} from "@/lib/ask"
import {
  outcomeMessage,
  signedOnCard,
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

function SettingsProposalCard({
  proposal,
  state,
  busy,
  onSign,
}: {
  proposal: AskSettingsProposal
  state: SettingsProposalState | undefined
  busy: boolean
  onSign: () => void
}) {
  const ended =
    state === undefined || state.status === "signing"
      ? undefined
      : outcomeMessage(state)
  return (
    <Card>
      <CardHeader className="flex flex-col gap-2">
        <Badge variant="secondary" className="self-start">
          Proposed
        </Badge>
        <CardTitle>
          <h3 className="break-words">{proposal.what}</h3>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col items-start gap-3">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">From</dt>
          <dd className="break-words">{proposal.from}</dd>
          <dt className="text-muted-foreground">To</dt>
          <dd className="break-words">{proposal.to}</dd>
          <dt className="text-muted-foreground">Ceremony</dt>
          <dd className="font-mono">{proposal.ceremony.purpose}</dd>
        </dl>
        {proposal.ceremony.purpose === "manifest.pin" ? (
          <Link
            href="/connectors"
            className="inline-flex min-h-11 items-center underline underline-offset-4"
          >
            Re-pin on Connectors
          </Link>
        ) : proposal.ceremony.target === "file-roots" ? (
          <ReviewFoldersLink request={proposal.ceremony.payload} />
        ) : (
          <>
            {state?.status !== "saved" && (
              <Button className="min-h-11" disabled={busy} onClick={onSign}>
                Sign with passkey
              </Button>
            )}
            {state?.status === "signing" && <p role="status">Signing…</p>}
            {ended && (
              <p
                role={ended.role}
                className={
                  ended.role === "alert"
                    ? "text-sm text-destructive"
                    : "flex items-center gap-2 text-sm"
                }
              >
                {state?.status === "saved" && (
                  <Check aria-hidden className="size-4" />
                )}
                {ended.text}
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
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
  onCancel,
  onPropose,
  onSign,
  onOpenSearch,
  onOpenLeanings,
  threads,
  keyboardInset = 0,
  retry,
}: {
  /** The latest turn: idle, in flight, failed, or answered. */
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
  inputRef?: React.Ref<HTMLInputElement>
  onInput: (text: string) => void
  onSubmit: () => void
  onRetry: () => void
  onCancel: () => void
  onPropose: (index: number) => void
  onSign: (index: number) => void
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
  return (
    <div
      className={`mx-auto flex w-full flex-1 gap-6 ${threads ? "max-w-5xl" : "max-w-3xl"}`}
    >
      {threads && (
        <ThreadRail
          list={threads.list}
          open={threads.open}
          now={threads.now}
          onSelect={threads.onSelect}
        />
      )}
      <div className="flex max-w-3xl min-w-0 flex-1 flex-col gap-5">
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
            <ThreadScope thread={threads.open} />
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
        <div className="flex min-w-0 flex-1 flex-col content-start gap-5">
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
          {inTranscript && (
            <div
              role="log"
              aria-label="Conversation"
              className="flex min-w-0 flex-col gap-5"
            >
              <StoredTranscript turns={stored} />
              {history.map((turn, index) => (
                <React.Fragment key={index}>
                  <QuestionBubble question={turn.question} />
                  <AskReply
                    result={turn.result}
                    signalCounts={signalCounts}
                    noMatch={noMatchFor(turn.result, turn.question)}
                  />
                </React.Fragment>
              ))}
              {state.status !== "idle" && (
                <QuestionBubble question={state.question} />
              )}
              {state.status === "running" && (
                <div className="flex flex-col gap-3" aria-busy="true">
                  <div className="flex items-center justify-between gap-3">
                    <p role="status">Thinking…</p>
                    <Button
                      variant="ghost"
                      className="min-h-11"
                      onClick={onCancel}
                    >
                      Cancel
                    </Button>
                  </div>
                  {state.text ? (
                    <Card>
                      <CardContent>
                        {/* The text is provisional and is replaced by the checked answer, so it is not announced as it grows. */}
                        <p
                          className="break-words whitespace-pre-wrap text-muted-foreground"
                          aria-label="Eido's answer so far"
                          aria-live="off"
                        >
                          {state.text}
                        </p>
                      </CardContent>
                    </Card>
                  ) : (
                    <Skeleton className="h-24 w-full" />
                  )}
                </div>
              )}
              {state.status === "error" && (
                <Alert variant="destructive">
                  <AlertDescription>
                    <p>The local model is not responding. Check the Mac.</p>
                    <Button
                      variant="outline"
                      className="min-h-11 self-start"
                      onClick={onRetry}
                    >
                      Retry
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
              {result && state.status === "ready" && (
                <AskReply
                  result={result}
                  signalCounts={signalCounts}
                  noMatch={noMatchFor(result, state.question)}
                />
              )}
            </div>
          )}
          {result?.proposals && result.proposals.length > 0 && (
            <section
              aria-label="Settings proposals"
              className="flex flex-col gap-3"
            >
              {result.proposals.map((proposal, index) => (
                <SettingsProposalCard
                  key={index}
                  proposal={proposal}
                  state={settings[index]}
                  busy={busy}
                  onSign={() => onSign(index)}
                />
              ))}
            </section>
          )}
          {result && actionableFollowUps(result).length > 0 && (
            <section
              aria-label="Follow-up proposals"
              className="flex flex-col gap-3"
            >
              {actionableFollowUps(result).map((followUp, index) => {
                const proposal = proposals[index]
                return (
                  <Card key={index}>
                    <CardHeader>
                      <CardTitle>{followUp.label}</CardTitle>
                    </CardHeader>
                    <CardContent className="flex flex-col items-start gap-3">
                      {proposal?.status === "proposed" ? (
                        <p
                          role="status"
                          className="flex flex-wrap items-center gap-2"
                        >
                          <Check aria-hidden className="size-4" />
                          Proposed{" "}
                          <Link
                            className="inline-flex min-h-11 items-center underline underline-offset-4"
                            href={proposal.href}
                          >
                            {proposal.href === "/queue"
                              ? "Open Queue"
                              : "Open Activity"}
                          </Link>
                        </p>
                      ) : (
                        <>
                          <Button
                            variant="outline"
                            className="min-h-11 max-w-full text-left whitespace-normal"
                            disabled={busy || proposal?.status === "error"}
                            onClick={() => onPropose(index)}
                          >
                            {followUp.label}
                          </Button>
                          {proposal?.status === "proposing" && (
                            <p role="status">Proposing…</p>
                          )}
                          {proposal?.status === "error" && (
                            <div className="flex flex-col gap-2">
                              <p
                                role="alert"
                                className="text-sm text-destructive"
                              >
                                Could not confirm the proposal. Check Activity
                                before trying again.
                              </p>
                              <Link
                                href="/activity"
                                className="inline-flex min-h-11 items-center underline underline-offset-4"
                              >
                                Open Activity
                              </Link>
                            </div>
                          )}
                        </>
                      )}
                    </CardContent>
                  </Card>
                )
              })}
            </section>
          )}
          {retry}
        </div>
        <form
          className="sticky bottom-[calc(52px+env(safe-area-inset-bottom)+var(--ask-keyboard-inset))] bg-background py-3 md:bottom-0"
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
              <InputGroup className="h-auto min-h-14">
                <InputGroupInput
                  id={ASK_INPUT_ID}
                  ref={inputRef}
                  value={input}
                  maxLength={2000}
                  disabled={busy || offline || archived}
                  placeholder="Ask about mail, calendar, files…"
                  className="min-h-14 text-base"
                  onChange={(event) => onInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      (event.metaKey || event.ctrlKey)
                    ) {
                      event.preventDefault()
                      event.currentTarget.form?.requestSubmit()
                    }
                  }}
                  onFocus={(event) =>
                    event.currentTarget.scrollIntoView({ block: "nearest" })
                  }
                />
                <InputGroupAddon align="inline-end">
                  <Button
                    type="submit"
                    size="icon"
                    className="min-h-11 min-w-11"
                    aria-label="Send question"
                    disabled={
                      busy || offline || archived || input.trim() === ""
                    }
                  >
                    <ArrowUp aria-hidden />
                  </Button>
                </InputGroupAddon>
              </InputGroup>
            </Field>
          </FieldGroup>
        </form>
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
  const [input, setInput] = React.useState("")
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
  const inputRef = React.useRef<HTMLInputElement>(null)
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
  React.useEffect(() => {
    const controller = new AbortController()
    void loadThreads(controller.signal).then((loaded) => {
      if (controller.signal.aborted) return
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
  }, [])
  React.useEffect(() => {
    if (threadList === undefined) return
    const controller = new AbortController()
    void loadTranscript(threadId, controller.signal).then((value) => {
      if (!controller.signal.aborted) setStored({ key: transcriptKey, value })
    })
    return () => controller.abort()
  }, [threadList, threadId, transcriptKey])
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
    const controller = new AbortController()
    controllers.current.add(controller)
    running.current = controller
    setProposals({})
    setSettings({})
    setInput("")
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
    } else setPending({ status: "error", question: asked })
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
  async function sign(index: number) {
    if (lock.current || state.status !== "ready") return
    const ceremony = state.result.proposals?.[index]?.ceremony
    if (
      ceremony === undefined ||
      !signedOnCard(ceremony) ||
      settings[index]?.status === "saved"
    )
      return
    lock.current = true
    setSettings((previous) => ({ ...previous, [index]: { status: "signing" } }))
    const outcome = await signProposal(ceremony)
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
    onRetryTranscript: () => setTranscriptAttempt((n) => n + 1),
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
        if (state.status === "error") void submit(state.question)
      }}
      onCancel={cancel}
      onPropose={(index) => {
        void propose(index)
      }}
      onSign={(index) => {
        void sign(index)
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
