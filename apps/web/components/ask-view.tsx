"use client"

import * as React from "react"
import { flushSync } from "react-dom"
import { useSearchParams } from "next/navigation"
import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  Folder,
  LayoutGrid,
  MessageSquare,
} from "lucide-react"
import type { AccessConfirm } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Field, FieldLabel } from "@eido/ui/components/field"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@eido/ui/components/input-group"
import { Kbd } from "@eido/ui/components/kbd"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from "@eido/ui/components/message-scroller"
import { ChatProvider, type Chat } from "@/components/ask-chat"
import { EverythingDialog } from "@/components/ask-everything"
import {
  TurnReply,
  type ProposalState,
  type TurnActions,
} from "@/components/ask-reply"
import {
  ArchivedNotice,
  StoredTranscript,
  TranscriptLoading,
  type TranscriptState,
} from "@/components/ask-threads"
import { QuestionBubble } from "@/components/ask-turn"
import { ConnectionBanner } from "@/components/connection-banner"
import { ReadProblem } from "@/components/day-section"
import { useMailSignalCounts } from "@/components/mail-signals"
import { useQueueCount, useRefreshQueueCount } from "@/components/queue-count"
import { useReachability } from "@/components/reachability"
import { RecoveryBanner } from "@/components/recovery-banner"
import type { OnProposed } from "@/components/request-box"
import { RetryRequest } from "@/components/retry-request"
import { NoticeLine } from "@/components/setup/notice-line"
import {
  ShortcutsProvider,
  useOpenLegend,
} from "@/components/shortcuts-provider"
import { FoldedCard, ThingCard } from "@/components/thing-card"
import { LeaveUnsaved } from "@/components/leave-unsaved"
import { OpenThingProvider } from "@/components/things/context"
import { Dot } from "@/components/things/marks"
import { useServerFacts } from "@/components/things/server-facts"
import { useRetryOnReturn } from "@/hooks/use-refresh-on-return"
import { useReloadAfterUpdate } from "@/hooks/use-reload-after-update"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { useWorkChanged } from "@/hooks/use-work-changed"
import {
  actionableFollowUps,
  loadAnswer,
  stopAnswer,
  submitFollowUp,
  type AskState,
} from "@/lib/ask"
import { checkDropped, DROPPED_CHECK_MS } from "@/lib/ask-dropped"
import { rejectionSeed } from "@/lib/ask-seed"
import {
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
  scopeLine,
  type Thread,
  type TranscriptLoad,
} from "@/lib/ask-threads"
import { performSignOut } from "@/lib/auth/sign-out"
import { goToUnlock } from "@/lib/auth/unlock"
import {
  activeCard,
  announcedCard,
  chatLog,
  emptyLog,
  keptCards,
  latestTurn,
  newId,
  placeHref,
  shownEntries,
  type CardEntry,
  type ChatEntry,
  type ChatLog,
  type TurnEntry,
  type TurnState,
} from "@/lib/chat-log"
import { chatAddress, hashTarget } from "@/lib/old-addresses"
import { readOpenCards, saveOpenCards, setChatPlace } from "@/lib/open-cards"
import { REQUEST_MAX_LENGTH } from "@/lib/proposals"
import { badgeText, type QueueCount } from "@/lib/queue/badge"
import { firstCard, setupWasShown } from "@/lib/setup/first-card"
import { serviceWorkers } from "@/lib/service-worker"
import { ASK_INPUT_ID, isDialogOpen } from "@/lib/shortcuts"
import { saveTextDraft, useTextDraft } from "@/lib/text-draft"
import { NO_WORDS, wordsUnder, type Words } from "@/lib/typed-words"
import {
  canOpen,
  openedThing,
  thingAskedFor,
  thingOf,
  type OpenThing,
  type ThingKind,
  type ThingParams,
} from "@/lib/things"
import { holdUnsaved, unsavedTitles } from "@/lib/unsaved-work"

/** Where the owner goes once they let go of what is not saved in the cards named. */
type Leaving = { to: { thread: string } | "signed-out"; names: string[] }

/** How long the answer to a stopped question is still heard, for a change that got through. */
const STOPPED_ANSWER_MS = 60_000

/** What became of a turn's cards, by the turn and then by the card's place in its answer. */
type ByTurn<T> = Readonly<Record<string, Readonly<Record<number, T>>>>

function withCard<T>(
  states: ByTurn<T>,
  turn: string,
  index: number,
  state: T
): ByTurn<T> {
  return { ...states, [turn]: { ...states[turn], [index]: state } }
}

function anyIs(states: ByTurn<{ status: string }>, status: string): boolean {
  return Object.values(states).some((cards) =>
    Object.values(cards).some((card) => card.status === status)
  )
}

/** The shortcuts above the question box, in order. */
const CHIPS = [
  "day",
  "waiting",
  "bills",
  "access",
  "documents",
  "done",
] as const satisfies readonly ThingKind[]

function ChatHeader({ onEverything }: { onEverything: () => void }) {
  return (
    <header className="flex shrink-0 items-center gap-2 px-4 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2 md:px-5">
      <h1 className="mr-auto flex items-center gap-2 text-lg font-semibold tracking-tight">
        <span
          aria-hidden
          className="size-3 rounded-full border-[3px] border-foreground"
        />
        eido
      </h1>
      <Button variant="outline" className="min-h-11" onClick={onEverything}>
        <LayoutGrid aria-hidden />
        Everything
        <Kbd aria-hidden className="hidden pointer-fine:inline-flex">
          ⌘K
        </Kbd>
      </Button>
    </header>
  )
}

function Chips({
  queue,
  onOpen,
}: {
  queue: QueueCount
  onOpen: (kind: ThingKind) => void
}) {
  // The one count that stays on screen whatever the conversation shows.
  const waiting = queue.status === "ready" ? badgeText(queue.count) : null
  return (
    <div
      role="group"
      aria-label="Shortcuts"
      className="-mx-4 flex gap-1.5 overflow-x-auto px-4 py-2 [scrollbar-width:none] md:-mx-5 md:px-5"
    >
      {CHIPS.map((kind) => {
        const { title, icon: Icon } = thingOf(kind)
        const count = kind === "waiting" ? waiting : null
        return (
          <Button
            key={kind}
            aria-label={count === null ? undefined : `${title}, ${count}`}
            variant="outline"
            className="min-h-11 shrink-0 rounded-full md:min-h-10"
            onClick={() => onOpen(kind)}
          >
            <Icon aria-hidden className="text-muted-foreground" />
            {title}
            {count !== null && (
              <span className="font-semibold text-wait tabular-nums">
                {count}
              </span>
            )}
          </Button>
        )
      })}
    </div>
  )
}

/** Which conversation the box writes to when it is not the main one, and the way back. */
function ScopeLine({
  thread,
  onLeave,
}: {
  thread: Thread
  onLeave: () => void
}) {
  const Icon = thread.scope === null ? MessageSquare : Folder
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <Icon aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 break-words">
        {scopeLine(thread) ?? thread.name}
      </span>
      <Button
        variant="ghost"
        className="ml-auto min-h-11 shrink-0"
        onClick={onLeave}
      >
        <ChevronLeft aria-hidden />
        Main chat
      </Button>
    </div>
  )
}

/** Brings what just opened to the top of the conversation. */
function ScrollToShown({ show }: { show: ChatLog["show"] }) {
  const { scrollToMessage } = useMessageScroller()
  React.useEffect(() => {
    if (show !== null) scrollToMessage(show.id, { align: "start" })
  }, [show, scrollToMessage])
  return null
}

/** Says that a card opened further down, and leads to it. The page itself stays where it is. */
function Announced({
  card,
  onGo,
}: {
  card: CardEntry | undefined
  onGo: () => void
}) {
  return (
    <div role="status" className="flex justify-center empty:hidden">
      {card === undefined ? null : (
        <Button
          variant="outline"
          className="mt-2 min-h-11 rounded-full md:min-h-9"
          onClick={onGo}
        >
          <Dot mark="waits" />
          {thingOf(card.kind).title}
          <span className="sr-only">, further down</span>
          <ArrowDown aria-hidden className="text-muted-foreground" />
        </Button>
      )}
    </div>
  )
}

type AskScreenProps = {
  log: ChatLog
  thread: Thread
  transcript: TranscriptState
  input: string
  /** The newest answer's follow-ups and settings cards. */
  actions: TurnActions
  /** Eido cannot be reached: the question box is off. */
  offline?: boolean
  keyboardInset?: number
  inputRef?: React.RefObject<HTMLTextAreaElement | null>
  onInput: React.ChangeEventHandler<HTMLTextAreaElement>
  onSubmit: () => void
  /** Asks a failed or dropped question again. */
  onRetry: () => void
  /** Looks again for the answer to a question whose connection dropped. */
  onCheck: () => void
  onCancel: () => void
  onProposed: OnProposed
  onRetryTranscript: () => void
  onOpen: (kind: ThingKind, params?: ThingParams) => void
  onFull: (id: string) => void
  onCloseFull: () => void
  onTouch: (id: string) => void
  onUnsaved: (id: string, unsaved: boolean) => void
  /** Goes to the card that opened by itself. */
  onGo: () => void
  onLeaveThread: () => void
}

/** The conversation with its cards, and the box under it. */
export function AskScreen({
  log,
  thread,
  transcript,
  input,
  actions,
  offline = false,
  keyboardInset = 0,
  inputRef,
  onInput,
  onSubmit,
  onRetry,
  onCheck,
  onCancel,
  onProposed,
  onRetryTranscript,
  onOpen,
  onFull,
  onCloseFull,
  onTouch,
  onUnsaved,
  onGo,
  onLeaveThread,
}: AskScreenProps) {
  const queue = useQueueCount()
  const entries = shownEntries(log)
  const latest = latestTurn(log)?.id
  const active = activeCard(log)?.id
  const signalCounts = useMailSignalCounts(
    entries.flatMap((entry) =>
      entry.type === "turn" && entry.turn.status === "ready"
        ? entry.turn.result.citations.map(({ documentId }) => documentId)
        : []
    )
  )
  const stored = transcript.status === "ready" ? transcript.turns : []
  const empty = stored.length === 0 && entries.length === 0
  const closed = offline || thread.archived
  const off = closed || actions.busy
  const typing = () => document.activeElement?.id === ASK_INPUT_ID

  const entryRow = (entry: ChatEntry, index: number) => {
    switch (entry.type) {
      case "said":
        return (
          <MessageScrollerItem key={entry.id} messageId={entry.id} scrollAnchor>
            <QuestionBubble question={entry.text} />
          </MessageScrollerItem>
        )
      case "card":
        return (
          <MessageScrollerItem
            key={entry.id}
            messageId={entry.id}
            // Its own words above it are what the conversation scrolls to.
            scrollAnchor={
              !entry.folded &&
              entry.quiet !== true &&
              entries[index - 1]?.type !== "said"
            }
          >
            {entry.folded && log.full !== entry.id ? (
              <FoldedCard
                card={entry}
                onOpen={() => onOpen(entry.kind, entry.params)}
              />
            ) : (
              <ThingCard
                card={entry}
                full={log.full === entry.id}
                active={active === entry.id}
                asked={log.show?.focus === entry.id ? log.show : null}
                mayFocus={() => !typing()}
                onFull={() => onFull(entry.id)}
                onClose={onCloseFull}
                onTouch={() => onTouch(entry.id)}
                onUnsaved={(unsaved) => onUnsaved(entry.id, unsaved)}
              />
            )}
          </MessageScrollerItem>
        )
      case "retry":
        return (
          <MessageScrollerItem key={entry.id} messageId={entry.id}>
            <RetryRequest request={entry.request} onProposed={onProposed} />
          </MessageScrollerItem>
        )
      case "turn": {
        const { turn } = entry
        return (
          <React.Fragment key={entry.id}>
            <MessageScrollerItem messageId={entry.id} scrollAnchor>
              <QuestionBubble question={turn.question} />
            </MessageScrollerItem>
            <MessageScrollerItem messageId={`${entry.id}-reply`}>
              <TurnReply
                turn={turn}
                offline={offline}
                signalCounts={signalCounts}
                noMatch={
                  turn.status === "ready"
                    ? noMatchLabel(turn.result, turn.question, thread)
                    : undefined
                }
                actions={entry.id === latest ? actions : undefined}
                onCancel={onCancel}
                onRetry={onRetry}
                onCheck={onCheck}
                onProposed={onProposed}
              />
            </MessageScrollerItem>
          </React.Fragment>
        )
      }
    }
  }

  return (
    <>
      <main className="flex min-h-0 flex-1 flex-col">
        {(thread.archived || transcript.status !== "ready" || empty) && (
          <div className="mx-auto flex w-full max-w-[720px] flex-col gap-3 px-4 pt-2 md:px-5">
            {thread.archived && <ArchivedNotice />}
            {transcript.status === "error" && (
              <ReadProblem
                text="Couldn't load this chat."
                onRetry={onRetryTranscript}
              />
            )}
            {transcript.status === "loading" && entries.length === 0 && (
              <TranscriptLoading />
            )}
            {transcript.status === "ready" && empty && (
              <p role="status" className="text-muted-foreground">
                Ask about your mail, calendar and files.
              </p>
            )}
          </div>
        )}
        <MessageScrollerProvider
          key={thread.id}
          autoScroll={!log.still}
          defaultScrollPosition="last-anchor"
        >
          <ScrollToShown show={log.show} />
          <MessageScroller className="h-auto flex-1">
            <MessageScrollerViewport className="px-4 md:px-5">
              <MessageScrollerContent
                aria-label="Conversation"
                aria-busy={
                  latestTurn(log)?.turn.status === "running" ? true : undefined
                }
                className="mx-auto w-full max-w-[720px] gap-4 pt-1 pb-4"
              >
                <StoredTranscript turns={stored} />
                {entries.map(entryRow)}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton className="size-11 md:size-8" />
          </MessageScroller>
        </MessageScrollerProvider>
      </main>
      <footer className="shrink-0 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-5">
        <div className="mx-auto max-w-[720px]">
          <Announced card={announcedCard(log)} onGo={onGo} />
          <Chips queue={queue} onOpen={onOpen} />
          {thread.id !== MAIN_THREAD_ID && (
            <ScopeLine thread={thread} onLeave={onLeaveThread} />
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
            <Field data-disabled={off}>
              <FieldLabel className="sr-only" htmlFor={ASK_INPUT_ID}>
                Message eido
              </FieldLabel>
              <InputGroup className="items-end rounded-3xl">
                <InputGroupTextarea
                  id={ASK_INPUT_ID}
                  ref={inputRef}
                  rows={1}
                  value={input}
                  maxLength={REQUEST_MAX_LENGTH}
                  disabled={closed}
                  // Not off while a question runs: that would drop the focus, and the keys typed
                  // ahead would go to the page.
                  readOnly={actions.busy}
                  aria-busy={actions.busy}
                  placeholder="Ask, or say what to do"
                  enterKeyHint="send"
                  autoComplete="off"
                  className="max-h-40 min-h-13 px-4 py-3.5 text-base md:text-base"
                  onChange={onInput}
                  onKeyDown={(event) => {
                    // An input method uses Enter and Esc to pick a word.
                    if (event.nativeEvent.isComposing) return
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault()
                      // Held since before the box had the keyboard, as on Stop.
                      if (event.repeat) return
                      event.currentTarget.form?.requestSubmit()
                    } else if (event.key === "Escape")
                      event.currentTarget.blur()
                  }}
                  onFocus={(event) =>
                    event.currentTarget.scrollIntoView({ block: "nearest" })
                  }
                />
                <InputGroupAddon align="inline-end" className="py-1">
                  <InputGroupButton
                    type="submit"
                    variant="default"
                    size="icon-sm"
                    className="size-11 rounded-full"
                    aria-label="Send"
                    disabled={off || input.trim() === ""}
                  >
                    <ArrowUp aria-hidden />
                  </InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
            </Field>
          </form>
        </div>
      </footer>
    </>
  )
}

/** The mark of a full-size card on its entry in the browser's history, so Back closes it. */
function fullSizeIn(state: unknown): string | null {
  return typeof state === "object" &&
    state !== null &&
    "eidoFull" in state &&
    typeof state.eidoFull === "string"
    ? state.eidoFull
    : null
}

/** Takes the query and the hash off the address. */
function cleanAddress() {
  window.history.replaceState(
    window.history.state,
    "",
    window.location.pathname
  )
  // The router hears of an address only once it is mounted, and only from a state that is not its
  // own. Without this it would take the same address asked for again as no change.
  queueMicrotask(() => {
    const full = fullSizeIn(window.history.state)
    window.history.replaceState(
      full === null ? null : { eidoFull: full },
      "",
      window.location.pathname
    )
  })
}

/** What the service worker posts when a tapped alert finds the chat already open (public/sw.js). */
function alertThing(data: unknown): OpenThing | null {
  return typeof data === "object" &&
    data !== null &&
    "type" in data &&
    data.type === "eido:open" &&
    "search" in data &&
    typeof data.search === "string"
    ? openedThing(data.search)
    : null
}

/** What the page's address asks for: a thing, with the part of it a hash names, or a conversation. */
function readAddress(): { thing: OpenThing | null; thread: string | null } {
  const { search, hash } = window.location
  const opened = openedThing(search)
  const part = opened && hashTarget(opened.kind, hash)
  return {
    thing:
      opened && part
        ? {
            ...opened,
            kind: part.kind,
            params: { ...opened.params, ...part.params },
          }
        : opened,
    thread: new URLSearchParams(search).get("thread"),
  }
}

/** The words of a question, to put back in the box or to ask again. */
function askedWords(turn: TurnState): Words {
  return {
    text: turn.question,
    typed: turn.status !== "ready" && turn.typed === true,
  }
}

/** The bar and the dialog the header button opens, which needs the legend's opener around it. */
function Everything(
  props: Omit<React.ComponentProps<typeof EverythingDialog>, "onLegend">
) {
  return <EverythingDialog {...props} onLegend={useOpenLegend()} />
}

export function AskView() {
  const { devPanel } = useServerFacts()
  const queue = useQueueCount()
  const recount = useRefreshQueueCount()
  const workChanged = useWorkChanged()
  const settingsChanged = useSettingsChanged(() => undefined)
  const inputRef = React.useRef<HTMLTextAreaElement>(null)
  const { words: input, onInput, putWords } = useTextDraft("ask", inputRef)
  const inBox = React.useRef(input)
  React.useEffect(() => {
    inBox.current = input
  }, [input])
  const [keyboardInset, setKeyboardInset] = React.useState(0)
  const [log, dispatch] = React.useReducer(chatLog, MAIN_THREAD_ID, emptyLog)
  const [everything, setEverything] = React.useState(false)
  const latest = latestTurn(log)
  const pending: TurnState | undefined = latest?.turn
  const status: AskState["status"] = pending?.status ?? "idle"
  const offline = useReachability() === "unreachable"
  /** The question in flight, and the name core stops it by. */
  const running = React.useRef<{
    controller: AbortController
    askId: string
    stopped: boolean
    /** What was in the box when it was stopped, and is under its words there. */
    under?: Words
    /** Ends the wait for a stopped question's answer. */
    giveUp?: ReturnType<typeof setTimeout>
  }>(undefined)
  const [proposals, setProposals] = React.useState<ByTurn<ProposalState>>({})
  const [settings, setSettings] = React.useState<ByTurn<SettingsProposalState>>(
    {}
  )
  /** What has the floor: a question, or a card being proposed or signed. Only it gives it back. */
  const lock = React.useRef<object>(undefined)
  const controllers = React.useRef(new Set<AbortController>())
  const threadId = log.thread
  // The thread list: undefined until core answers. A failed list leaves the main chat alone.
  const [threadList, setThreadList] = React.useState<readonly Thread[]>()
  const [threadsRead, setThreadsRead] =
    React.useState<Chat["threadsRead"]>("loading")
  const [listAttempt, setListAttempt] = React.useState(0)
  // A conversation asked for by address, opened once the list has it, and the card to open there.
  const wantedThread = React.useRef<{ id: string; thing: OpenThing | null }>(
    undefined
  )
  /** What the owner touched or went to last is in a card, and not the box or an answer. */
  const inCard = React.useRef(false)
  const [leaving, setLeaving] = React.useState<Leaving | null>(null)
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
  const threads = threadList ?? [MAIN_THREAD]
  const thread = threads.find(({ id }) => id === threadId) ?? MAIN_THREAD
  const busy =
    status === "running" ||
    anyIs(proposals, "proposing") ||
    anyIs(settings, "signing")
  useReloadAfterUpdate(busy)

  /**
   * Puts a card at the end of the conversation, or over it at full size. What waits is counted
   * again, unless it was `counted` just now, as when the chat itself opens.
   */
  function open(
    kind: ThingKind,
    params: ThingParams = {},
    options: {
      full?: boolean
      said?: string
      unasked?: boolean
      counted?: boolean
    } = {}
  ) {
    if (!canOpen(kind, devPanel)) return
    dispatch({
      type: "open",
      id: newId(),
      kind,
      params,
      full: options.full === true,
      said: options.said,
      unasked: options.unasked,
      elsewhere: inCard.current,
    })
    if (options.counted !== true) recount()
  }

  // The browser's history follows the full-size card: a new entry when one opens, so Back closes it.
  const full = log.full
  React.useEffect(() => {
    if (full !== null && fullSizeIn(window.history.state) !== full)
      window.history.pushState({ eidoFull: full }, "", window.location.pathname)
  }, [full])
  React.useEffect(() => {
    const onPop = (event: PopStateEvent) =>
      dispatch({ type: "full", id: fullSizeIn(event.state) })
    window.addEventListener("popstate", onPop)
    return () => window.removeEventListener("popstate", onPop)
  }, [])
  function closeFull() {
    if (fullSizeIn(window.history.state) !== null) window.history.back()
    else dispatch({ type: "full", id: null })
  }
  /** Leaves full size for the conversation itself, however many cards deep. */
  function leaveFull() {
    if (log.full === null) return
    window.history.replaceState(null, "", window.location.pathname)
    dispatch({ type: "full", id: null })
  }
  React.useEffect(() => {
    if (full === null) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !isDialogOpen())
        closeFull()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [full])

  // What the address asks for is opened once, then the address is cleaned: a reload brings the
  // cards back from this tab instead of opening the same one again.
  const search = useSearchParams()?.toString()
  const started = React.useRef(false)
  /** Unless the owner opened or asked something while the Mac was answering. */
  const openFirst = React.useEffectEvent((kind: ThingKind) => {
    if (log.entries.length === 0 && log.thread === MAIN_THREAD_ID)
      open(kind, {}, { unasked: true, counted: true })
  })
  const readChatAddress = React.useEffectEvent(() => {
    const first = !started.current
    started.current = true
    const { thing, thread: wanted } = readAddress()
    if (first) {
      const cards = readOpenCards().filter(({ kind }) =>
        canOpen(kind, devPanel)
      )
      dispatch({
        type: "restore",
        cards,
        full: fullSizeIn(window.history.state),
      })
      if (thing === null && wanted === null && cards.length === 0) {
        if (setupWasShown()) open("day", {}, { unasked: true })
        else void firstCard().then(openFirst)
      }
    }
    if (window.location.search !== "" || window.location.hash !== "")
      cleanAddress()
    if (wanted !== null) openThread(wanted, thing)
    else if (thing !== null)
      open(thing.kind, thing.params, { full: thing.full })
  })
  React.useEffect(() => {
    readChatAddress()
  }, [search])
  React.useEffect(() => {
    if (!started.current) return
    saveOpenCards(keptCards(log, MAIN_THREAD_ID))
    setChatPlace(placeHref(log, MAIN_THREAD_ID))
  }, [log])

  const unsaved = [
    ...new Set(
      log.entries.flatMap((entry) =>
        entry.type === "card" && entry.unsaved === true
          ? [thingOf(entry.kind).title]
          : []
      )
    ),
  ]
  const unsavedNames = unsaved.join("\n")
  React.useEffect(() => {
    if (unsavedNames !== "") return holdUnsaved(unsavedNames.split("\n"))
  }, [unsavedNames])

  const openAlert = React.useEffectEvent(({ kind, params }: OpenThing) => {
    leaveFull()
    open(kind, params)
  })
  React.useEffect(() => {
    const worker = serviceWorkers()
    if (worker === null) return
    const onMessage = (event: MessageEvent<unknown>) => {
      const thing = alertThing(event.data)
      if (thing !== null) openAlert(thing)
    }
    worker.addEventListener("message", onMessage)
    return () => worker.removeEventListener("message", onMessage)
  }, [])

  function noticePlace({ target }: React.SyntheticEvent) {
    inCard.current =
      target instanceof Element && target.closest("[data-thing]") !== null
  }

  /** A link to a thing opens its card here instead of loading the page again. */
  function onLinkClick(event: React.MouseEvent) {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      !(event.target instanceof Element)
    )
      return
    const link = event.target.closest("a")
    if (link === null || link.target === "_blank" || link.download !== "")
      return
    const url = new URL(link.href, window.location.href)
    if (url.origin !== window.location.origin) return
    const address =
      url.pathname === "/" ? `/${url.search}${url.hash}` : chatAddress(url)
    if (address === null) return
    const { search: query, hash } = new URL(address, url.origin)
    const linked = openedThing(query)
    const wanted = new URLSearchParams(query).get("thread")
    if (linked === null && wanted === null) return
    event.preventDefault()
    if (wanted !== null) return openThread(wanted)
    if (linked === null) return
    const part = hashTarget(linked.kind, hash)
    open(
      part?.kind ?? linked.kind,
      { ...linked.params, ...part?.params },
      { full: linked.full }
    )
  }

  function focusBox() {
    // The layer goes first: nothing behind it can take the keyboard before that.
    flushSync(leaveFull)
    inputRef.current?.focus()
  }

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
  React.useEffect(() => {
    const inFlight = controllers.current
    return () => {
      for (const controller of inFlight) controller.abort()
    }
  }, [])

  const openWanted = React.useEffectEvent((list: readonly Thread[]) => {
    const wanted = wantedThread.current
    wantedThread.current = undefined
    if (wanted === undefined) return
    if (list.some(({ id }) => id === wanted.id)) selectThread(wanted.id)
    const { thing } = wanted
    if (thing !== null) open(thing.kind, thing.params, { full: thing.full })
  })
  React.useEffect(() => {
    const controller = new AbortController()
    void loadThreads(controller.signal).then((loaded) => {
      if (controller.signal.aborted) return
      const list = loaded.status === "ready" ? loaded.threads : buildThreads([])
      // A list that could not be read again keeps the one that is known.
      setThreadList((known) =>
        loaded.status === "ready" ? list : (known ?? list)
      )
      setThreadsRead((was) => (was === "ready" ? was : loaded.status))
      openWanted(list)
    })
    return () => controller.abort()
  }, [listAttempt])
  const reloadThreads = React.useCallback(() => {
    setThreadsRead((was) => (was === "ready" ? was : "loading"))
    setListAttempt((n) => n + 1)
  }, [])
  const retryTranscript = () => {
    // A list that could not be read is asked for again with the conversation.
    reloadThreads()
    setTranscriptAttempt((n) => n + 1)
  }
  useRetryOnReturn(transcript.status === "error", retryTranscript)
  const listKnown = threadList !== undefined
  React.useEffect(() => {
    if (!listKnown) return
    const controller = new AbortController()
    void loadTranscript(threadId, controller.signal).then((value) => {
      if (!controller.signal.aborted) setStored({ key: transcriptKey, value })
    })
    return () => controller.abort()
  }, [listKnown, threadId, transcriptKey])

  // The connection of the latest question dropped and core may still answer it: look for the
  // answer now, again when the Mac is reachable, and while the page is open.
  const droppedAt = pending?.status === "dropped" ? pending.askedAt : undefined
  const givenUp =
    pending?.status === "dropped" && pending.check === "unanswered"
  const [checks, setChecks] = React.useState(0)
  const lookForAnswer = React.useEffectEvent(async (signal: AbortSignal) => {
    if (latest?.turn.status !== "dropped") return
    const { turn } = latest
    const found = await checkDropped(turn, threadId, signal)
    if (signal.aborted) return
    if (found.status !== "missing" && found.status !== "unreachable")
      saveTextDraft("ask", input)
    if (found.status !== "answered") {
      dispatch({ ...latest, turn: { ...turn, check: found.status } })
      return
    }
    // Core's copy of the thread holds this session's turns too.
    setStored({
      key: transcriptKey,
      value: { status: "ready", turns: found.turns },
    })
    dispatch({ type: "turns-stored" })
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
  React.useEffect(() => {
    // The box was off while the question ran; a card the owner went to keeps the keyboard.
    if (
      (status === "ready" || status === "error") &&
      (document.activeElement === null ||
        document.activeElement === document.body)
    )
      inputRef.current?.focus()
  }, [status])

  /**
   * Sends words as they are to core. A question that is asked again takes the place of the first
   * and keeps its `askId`, so core makes a change it asked for once and answers with that one.
   */
  async function submit({ text, typed }: Words, again?: TurnEntry) {
    const asked = text.trim()
    if (
      lock.current !== undefined ||
      offline ||
      thread.archived ||
      asked === ""
    )
      return
    const id = newId()
    const first = again?.asked ?? {
      askId: crypto.randomUUID(),
      askedAt: Date.now(),
    }
    const { askId, askedAt } = first
    const controller = new AbortController()
    controllers.current.add(controller)
    const asking: NonNullable<typeof running.current> = {
      controller,
      askId,
      stopped: false,
    }
    running.current = asking
    lock.current = asking
    // Asking an earlier question again leaves what is being typed.
    if (text === input.text) putWords(NO_WORDS)
    if (again !== undefined) dispatch({ type: "drop-turn", id: again.id })
    const show = (turn: TurnState) =>
      dispatch({ type: "turn", id, asked: first, turn })
    let turn: Extract<TurnState, { status: "running" }> = {
      status: "running",
      question: asked,
      typed,
    }
    const hear = (heard: Partial<typeof turn>) => {
      if (controller.signal.aborted || asking.stopped) return
      turn = { ...turn, ...heard }
      show(turn)
    }
    show(turn)
    const loaded = await loadAnswer(
      asked,
      controller.signal,
      {
        onFound: (found) => hear({ found }),
        onText: (delta) => hear({ text: (turn.text ?? "") + delta }),
      },
      threadId,
      askId,
      typed
    )
    controllers.current.delete(controller)
    clearTimeout(asking.giveUp)
    if (asking.stopped) {
      if (controller.signal.aborted || loaded.status !== "ready") return
      const under = asking.under ?? NO_WORDS
      if (inBox.current.text === wordsUnder({ text: asked, typed }, under).text)
        putWords(under)
    } else if (lock.current === asking) {
      running.current = undefined
      lock.current = undefined
    }
    if (controller.signal.aborted) return
    if (loaded.status === "ready") {
      show({ status: "ready", question: asked, result: loaded.value })
      const { proposalResult } = loaded.value
      if (proposalResult !== undefined) settle.current(asked, proposalResult)
    } else if (loaded.reason === "unauthenticated") {
      // Back in the box after signing in, before anything typed since.
      saveTextDraft("ask", wordsUnder({ text: asked, typed }, inBox.current))
      goToUnlock()
    } else if (loaded.reason === "network") {
      // Kept for a reload until core is known to have it; the box itself stays as it is.
      saveTextDraft("ask", wordsUnder({ text: asked, typed }, inBox.current))
      show({
        status: "dropped",
        question: asked,
        typed,
        askedAt,
        check: "checking",
      })
    } else
      show({ status: "error", question: asked, typed, reason: loaded.reason })
  }

  /**
   * After a request reached the gate: what waits opens under the answer, and a request the gate
   * refused whole is followed by the question why, with a way to propose it again.
   */
  const onProposed: OnProposed = (request, response) => {
    workChanged()
    const waiting = response.intents.find(({ state }) => state === "pending")
    // It comes when the answer does, maybe under a key already on its way down.
    if (waiting !== undefined)
      open("waiting", { intent: waiting.intentId }, { unasked: true })
    const seed = rejectionSeed(request, response)
    if (
      seed === undefined ||
      // Another question has the floor: this was a stopped one, whose words are in the box again.
      lock.current !== undefined ||
      log.entries.some(
        (entry) => entry.type === "retry" && entry.request === seed.request
      )
    )
      return
    void submit({ text: seed.question, typed: false })
    dispatch({ type: "retry", id: newId(), request: seed.request })
  }
  // An answer arrives long after the render that asked for it: it is settled by the newest one.
  const settle = React.useRef(onProposed)
  React.useEffect(() => {
    settle.current = onProposed
  })

  /** What was in the box and sent: words that name a thing open it, everything else goes to core. */
  function send() {
    const kind = thingAskedFor(input.text)
    if (kind === null || !canOpen(kind, devPanel)) return void submit(input)
    putWords(NO_WORDS)
    open(kind, {}, { said: input.text.trim() })
  }

  /**
   * Stops the turn in flight and puts its question back in the box, so nothing typed is lost. What
   * was already written of its answer stays, as a stopped one. Its
   * answer is still heard for a moment: a change that had reached the gate is shown, not repeated.
   */
  function cancel() {
    if (latest?.turn.status !== "running") return
    if (running.current !== undefined) {
      const { controller, askId } = running.current
      running.current.stopped = true
      running.current.under = input
      running.current.giveUp = setTimeout(
        () => controller.abort(),
        STOPPED_ANSWER_MS
      )
      void stopAnswer(askId)
    }
    running.current = undefined
    lock.current = undefined
    const { question, text, found } = latest.turn
    const words = askedWords(latest.turn)
    putWords(wordsUnder(words, input))
    dispatch(
      text === undefined || text === ""
        ? { type: "drop-turn", id: latest.id }
        : {
            ...latest,
            turn: {
              status: "stopped",
              question,
              typed: words.typed,
              text,
              found,
            },
          }
    )
    // Stop goes away with the keyboard on it, and its question is in the box again.
    inputRef.current?.focus()
  }
  /** Opens another thread, once the owner lets go of what is not saved in this one. */
  function selectThread(id: string) {
    leaveFull()
    if (id === threadId) return
    if (unsaved.length > 0) setLeaving({ to: { thread: id }, names: unsaved })
    else goToThread(id)
  }
  /** The turn in flight stops, and the session starts over on that thread. */
  function goToThread(id: string) {
    setLeaving(null)
    for (const controller of controllers.current) controller.abort()
    controllers.current.clear()
    running.current = undefined
    lock.current = undefined
    setProposals({})
    setSettings({})
    dispatch({ type: "thread", id })
  }
  /** Asks before the session ends: once it has, nothing can be saved any more. */
  function signOut() {
    const names = unsavedTitles()
    if (names.length > 0) setLeaving({ to: "signed-out", names })
    else void performSignOut()
  }
  /** Opens a thread by id, asking core for the list again when it is not known yet. */
  function openThread(id: string, thing: OpenThing | null = null) {
    if (threadList?.some((known) => known.id === id) === true) {
      selectThread(id)
      if (thing !== null) open(thing.kind, thing.params, { full: thing.full })
      return
    }
    wantedThread.current = { id, thing }
    if (threadList !== undefined) reloadThreads()
  }
  async function propose(index: number) {
    if (
      lock.current !== undefined ||
      latest?.turn.status !== "ready" ||
      proposals[latest.id]?.[index] !== undefined
    )
      return
    const { id, turn } = latest
    const followUp = actionableFollowUps(turn.result)[index]
    if (followUp === undefined) return
    const controller = new AbortController()
    lock.current = controller
    controllers.current.add(controller)
    setProposals((states) =>
      withCard(states, id, index, { status: "proposing" })
    )
    const loaded = await submitFollowUp(followUp.intent, controller.signal)
    controllers.current.delete(controller)
    if (controller.signal.aborted) return
    lock.current = undefined
    setProposals((states) => withCard(states, id, index, loaded))
    workChanged()
  }
  async function sign(index: number, strength: AccessConfirm) {
    if (lock.current !== undefined || latest?.turn.status !== "ready") return
    const { id, turn } = latest
    const ceremony = turn.result.proposals?.[index]?.ceremony
    const before = settings[id]?.[index]?.status
    if (
      ceremony === undefined ||
      !signedOnCard(ceremony) ||
      before === "saved" ||
      before === "closed"
    )
      return
    const signing = {}
    lock.current = signing
    setSettings((states) => withCard(states, id, index, { status: "signing" }))
    const outcome = await signProposal(ceremony, strength)
    // The chat may have moved to another conversation meanwhile, with a question of its own.
    if (lock.current === signing) lock.current = undefined
    setSettings((states) => withCard(states, id, index, outcome))
    if (outcome.status === "saved" || outcome.status === "closed")
      settingsChanged()
    // Closing access lets go of what waited under it.
    if (outcome.status === "closed") workChanged()
  }

  const chat: Chat = {
    threads,
    threadsRead,
    threadId,
    selectThread,
    reloadThreads,
    focusBox,
    signOut,
  }
  return (
    <ShortcutsProvider
      onOpen={open}
      onEverything={() => {
        if (everything) setEverything(false)
        else if (!isDialogOpen()) setEverything(true)
      }}
      onFocusBox={focusBox}
    >
      <OpenThingProvider value={open}>
        <ChatProvider value={chat}>
          <div
            className="contents"
            onClickCapture={onLinkClick}
            onFocusCapture={noticePlace}
            onPointerDownCapture={noticePlace}
          >
            <div
              inert={full !== null}
              className="flex h-dvh flex-col overflow-hidden"
            >
              <ChatHeader onEverything={() => setEverything(true)} />
              <ConnectionBanner />
              <RecoveryBanner open={activeCard(log)?.kind === "recovery"} />
              <NoticeLine active={activeCard(log)?.kind} />
              <AskScreen
                log={log}
                thread={thread}
                transcript={transcript}
                input={input.text}
                actions={{
                  proposals:
                    latest === undefined ? {} : (proposals[latest.id] ?? {}),
                  settings:
                    latest === undefined ? {} : (settings[latest.id] ?? {}),
                  busy,
                  onPropose: (index) => void propose(index),
                  onSign: (index, strength) => void sign(index, strength),
                }}
                offline={offline}
                inputRef={inputRef}
                keyboardInset={keyboardInset}
                onInput={onInput}
                onSubmit={send}
                onRetry={() => {
                  if (latest !== undefined)
                    void submit(askedWords(latest.turn), latest)
                }}
                onCheck={() => {
                  if (latest?.turn.status !== "dropped") return
                  dispatch({
                    ...latest,
                    turn: { ...latest.turn, check: "checking" },
                  })
                  setChecks((n) => n + 1)
                }}
                onCancel={cancel}
                onProposed={onProposed}
                onRetryTranscript={retryTranscript}
                onOpen={open}
                onFull={(id) => dispatch({ type: "full", id })}
                onCloseFull={closeFull}
                onTouch={(id) => dispatch({ type: "touch", id })}
                onUnsaved={(id, on) =>
                  dispatch({ type: "unsaved", id, unsaved: on })
                }
                onGo={() => dispatch({ type: "go" })}
                onLeaveThread={() => selectThread(MAIN_THREAD_ID)}
              />
            </div>
          </div>
          <LeaveUnsaved
            names={leaving?.names ?? []}
            leave={leaving?.to === "signed-out" ? "Sign out" : "Leave"}
            onStay={() => setLeaving(null)}
            onLeave={() => {
              if (leaving === null) return
              if (leaving.to !== "signed-out")
                return goToThread(leaving.to.thread)
              setLeaving(null)
              void performSignOut()
            }}
          />
          <Everything
            queue={queue}
            open={everything}
            onOpenChange={setEverything}
            onOpen={open}
            onAsk={(question) => {
              const words = { text: question, typed: false }
              leaveFull()
              inCard.current = false
              // What cannot be asked now waits in the box, under what the owner has there.
              if (busy || offline || thread.archived)
                putWords(wordsUnder(input, words))
              else void submit(words)
            }}
          />
        </ChatProvider>
      </OpenThingProvider>
    </ShortcutsProvider>
  )
}
