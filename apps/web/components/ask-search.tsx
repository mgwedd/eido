"use client"

import * as React from "react"
import { ChevronLeft, Library, Search, X } from "lucide-react"
import type { CoreApiConversationGet } from "@eido/schemas"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@eido/ui/components/input-group"
import { Item, ItemContent, ItemHeader } from "@eido/ui/components/item"
import { Marker, MarkerContent } from "@eido/ui/components/marker"
import { Message, MessageContent } from "@eido/ui/components/message"
import {
  Trace,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@eido/ui/components/trace"
import { PlainReply, QuestionBubble } from "@/components/ask-turn"
import { ConversationSkeleton } from "@/components/skeletons"
import { ToggleGroup, ToggleGroupItem } from "@eido/ui/components/toggle-group"
import { cn } from "@eido/ui/lib/utils"
import { useReachability } from "@/components/reachability"
import {
  conversationDate,
  isSearchable,
  KIND_FILTERS,
  loadConversation,
  loadSearch,
  matchCountLabel,
  MAX_QUERY_LENGTH,
  SEARCH_DEBOUNCE_MS,
  snippetParts,
  turnCountLabel,
  type ConversationLoad,
  type KindFilter,
  type SearchLoad,
  type SearchHit,
} from "@/lib/ask-search"
import { sourceCountLabel } from "@/lib/ask"

export type SearchListState =
  | { status: "empty" }
  | { status: "searching"; previous: readonly SearchHit[] }
  | { status: "results"; hits: readonly SearchHit[] }
  | { status: "none"; query: string }
  | { status: "error" }
export type ViewerState =
  | { status: "none" }
  | { status: "loading" }
  | { status: "ready"; conversation: CoreApiConversationGet }
  | { status: "gone" }
  | { status: "error" }

export const SEARCH_OFFLINE_MESSAGE =
  "Search needs the Mac, which is out of reach."

function statusMessage(list: SearchListState, offline: boolean): string {
  if (offline) return SEARCH_OFFLINE_MESSAGE
  switch (list.status) {
    case "searching":
      return "Searching…"
    case "results":
      return matchCountLabel(list.hits.length)
    case "none":
      return `No chats about “${list.query}”.`
    case "empty":
    case "error":
      return ""
  }
}

function Snippet({ snippet }: { snippet: string }) {
  return (
    <span className="text-sm break-words">
      {snippetParts(snippet).map((part, index) =>
        part.match ? (
          <mark
            key={index}
            className="rounded-sm bg-primary/25 px-0.5 text-foreground"
          >
            {part.text}
          </mark>
        ) : (
          <React.Fragment key={index}>{part.text}</React.Fragment>
        )
      )}
    </span>
  )
}

function isSelected(
  hit: SearchHit,
  selected: { conversation: string | null; turn: string | null }
): boolean {
  return (
    selected.conversation === hit.conversationId &&
    (hit.turnId ?? null) === selected.turn
  )
}

function ResultList({
  hits,
  dimmed,
  selected,
  threadNames,
  onOpen,
}: {
  hits: readonly SearchHit[]
  dimmed: boolean
  selected: { conversation: string | null; turn: string | null }
  threadNames?: ReadonlyMap<string, string>
  onOpen: (hit: SearchHit) => void
}) {
  return (
    <ul
      className={cn("flex flex-col gap-2", dimmed && "opacity-50")}
      aria-busy={dimmed}
    >
      {hits.map((hit, index) => {
        const current = isSelected(hit, selected)
        return (
          <li
            key={`${hit.conversationId}-${hit.turnId ?? "digest"}-${String(index)}`}
          >
            <Item
              variant="outline"
              size="sm"
              className={cn("min-h-11", current && "border-ring bg-muted")}
              render={
                <button
                  type="button"
                  className="text-left"
                  aria-current={current ? "true" : undefined}
                  onClick={() => onOpen(hit)}
                />
              }
            >
              <ItemHeader className="flex-wrap justify-start gap-1.5">
                <Badge
                  variant={hit.kind === "digest" ? "outline" : "secondary"}
                >
                  {hit.kind === "digest" ? "Summary" : "Message"}
                </Badge>
                {threadNames?.get(hit.conversationId) !== undefined && (
                  <Badge variant="outline">
                    {threadNames.get(hit.conversationId)}
                  </Badge>
                )}
              </ItemHeader>
              <ItemContent className="min-w-0">
                <Snippet snippet={hit.snippet} />
              </ItemContent>
            </Item>
          </li>
        )
      })}
    </ul>
  )
}

/** What core stored of an answer's sources: a label for each, with no title or date. */
function SourceLabels({ sources }: { sources: readonly string[] }) {
  if (sources.length === 0) return null
  return (
    <Trace>
      <TraceLine className="items-start">
        <TraceIcon className="mt-0.5">
          <Library />
        </TraceIcon>
        <TraceTitle className="whitespace-normal">
          {sourceCountLabel(sources.length)}:{" "}
          <span className="font-mono text-foreground">
            {sources.join(", ")}
          </span>
        </TraceTitle>
      </TraceLine>
    </Trace>
  )
}

const TARGET_OUTLINE = "outline-2 outline-offset-4 outline-ring rounded-xl"
const TARGET = { "data-target": "true", "aria-current": "true" } as const

/** Text core wrote over several turns, a summary or a digest, set apart from the turns by its label. */
function CondensedText({ label, text }: { label: string; text: string }) {
  return (
    <>
      <Marker variant="separator">
        <MarkerContent>
          <h4>{label}</h4>
        </MarkerContent>
      </Marker>
      <Message>
        <MessageContent>
          <p className="whitespace-pre-wrap text-muted-foreground">{text}</p>
        </MessageContent>
      </Message>
    </>
  )
}

function Turn({
  turn,
  target,
}: {
  turn: CoreApiConversationGet["turns"][number]
  target: boolean
}) {
  return (
    <div
      data-turn-id={turn.id}
      {...(target ? TARGET : {})}
      className={cn("flex flex-col gap-2", target && TARGET_OUTLINE)}
    >
      {turn.role === "user" ? (
        <QuestionBubble question={turn.text} />
      ) : turn.role === "summary" ? (
        <CondensedText label="Summary" text={turn.text} />
      ) : (
        <PlainReply text={turn.text}>
          <SourceLabels sources={turn.sources} />
        </PlainReply>
      )}
    </div>
  )
}

function Viewer({
  viewer,
  turn,
  onBack,
  onNewQuestion,
  onRetry,
}: {
  viewer: Exclude<ViewerState, { status: "none" }>
  turn: string | null
  onBack: () => void
  onNewQuestion: () => void
  onRetry: () => void
}) {
  const ref = React.useRef<HTMLElement>(null)
  const ready = viewer.status === "ready"
  React.useEffect(() => {
    if (!ready) return
    ref.current
      ?.querySelector<HTMLElement>('[data-target="true"]')
      ?.scrollIntoView({ block: "center" })
  }, [ready, turn])
  const back = (
    <Button
      variant="ghost"
      className="min-h-11 self-start @4xl:hidden"
      onClick={onBack}
    >
      <ChevronLeft aria-hidden />
      Back
    </Button>
  )
  return (
    <section
      ref={ref}
      aria-label="Conversation"
      className="flex min-w-0 flex-col gap-3"
    >
      {viewer.status !== "gone" && back}
      {viewer.status === "loading" && (
        <Card>
          <CardContent
            role="status"
            aria-label="Loading the chat"
            aria-busy="true"
            className="flex flex-col gap-3"
          >
            <ConversationSkeleton />
          </CardContent>
        </Card>
      )}
      {viewer.status === "gone" && (
        <Alert>
          <AlertDescription>
            <p>This chat is no longer kept.</p>
            <Button
              variant="outline"
              className="min-h-11 self-start"
              onClick={onBack}
            >
              Back
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {viewer.status === "error" && (
        <Alert variant="destructive">
          <AlertDescription>
            <p>Couldn&apos;t load this chat.</p>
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
      {viewer.status === "ready" && (
        <Card>
          <CardContent className="flex flex-col gap-6">
            <header className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex flex-col gap-0.5">
                <h3 className="font-semibold tabular-nums">
                  {conversationDate(viewer.conversation) ?? "Chat"}
                </h3>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {turnCountLabel(viewer.conversation.turns.length)}
                </p>
              </div>
              <Button
                variant="ghost"
                className="min-h-11"
                onClick={onNewQuestion}
              >
                Ask a new question
              </Button>
            </header>
            {viewer.conversation.turns.map((entry) => (
              <Turn
                key={entry.id}
                turn={entry}
                target={turn !== null && entry.id === turn}
              />
            ))}
            {viewer.conversation.digest && (
              <div
                {...(turn === null ? TARGET : {})}
                className={cn(
                  "flex flex-col gap-2",
                  turn === null && TARGET_OUTLINE
                )}
              >
                <CondensedText
                  label={`Summary of ${turnCountLabel(viewer.conversation.digest.coveredTurns)}`}
                  text={viewer.conversation.digest.text}
                />
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </section>
  )
}

export function AskSearchScreen({
  text,
  kind,
  offline,
  list,
  viewer,
  selected,
  threadNames,
  children,
  onText,
  onKind,
  onClearText,
  onRetry,
  onOpen,
  onBackToResults,
  onNewQuestion,
  onRetryViewer,
  ref,
}: {
  ref?: React.Ref<HTMLDivElement>
  text: string
  kind: KindFilter
  offline: boolean
  list: SearchListState
  viewer: ViewerState
  selected: { conversation: string | null; turn: string | null }
  /** Names of the bound threads, by conversation id: a hit from one carries its thread's name. */
  threadNames?: ReadonlyMap<string, string>
  /** Shown under the field until something is searched for. */
  children?: React.ReactNode
  onText: (text: string) => void
  onKind: (kind: KindFilter) => void
  onClearText: () => void
  onRetry: () => void
  onOpen: (hit: SearchHit) => void
  onBackToResults: () => void
  onNewQuestion: () => void
  onRetryViewer: () => void
}) {
  const viewing = viewer.status !== "none"
  const shown =
    list.status === "results"
      ? list.hits
      : list.status === "searching"
        ? list.previous
        : []
  return (
    <div
      ref={ref}
      className="grid min-w-0 items-start gap-4 @4xl:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]"
    >
      <section
        aria-label="Search results"
        className={cn(
          "flex min-w-0 flex-col gap-3",
          viewing && "@max-4xl:hidden"
        )}
      >
        <InputGroup className="h-auto min-h-11">
          <InputGroupAddon align="inline-start">
            <Search aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            aria-label="Search past chats"
            placeholder="Search past chats"
            value={text}
            maxLength={MAX_QUERY_LENGTH}
            disabled={offline}
            className="min-h-11 text-base"
            onChange={(event) => onText(event.target.value)}
            onKeyDown={(event) => {
              // Esc clears the field first; a second one is the card's.
              if (event.key === "Escape" && text !== "") {
                event.preventDefault()
                onClearText()
              }
            }}
          />
          {text !== "" && !offline && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-sm"
                className="min-h-11 min-w-11"
                aria-label="Clear"
                onClick={onClearText}
              >
                <X aria-hidden />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>
        {!isSearchable(text) && children}
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-2",
            !offline && !isSearchable(text) && "hidden"
          )}
        >
          <ToggleGroup
            aria-label="Show"
            variant="outline"
            spacing={1}
            value={[kind]}
            onValueChange={(next) => {
              const picked = KIND_FILTERS.find((f) => f.value === next[0])
              if (picked) onKind(picked.value)
            }}
          >
            {KIND_FILTERS.map((filter) => (
              <ToggleGroupItem
                key={filter.value}
                value={filter.value}
                disabled={offline}
                className="min-h-11 px-3 aria-pressed:bg-foreground aria-pressed:text-background @xs:px-4"
              >
                {filter.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <p role="status" className="text-sm text-muted-foreground">
            {statusMessage(list, offline)}
          </p>
        </div>
        {!offline && list.status === "error" && (
          <Alert variant="destructive">
            <AlertDescription>
              <p>Search is not answering. Check the Mac.</p>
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
        {!offline && shown.length > 0 && (
          <ResultList
            hits={shown}
            dimmed={list.status === "searching"}
            selected={selected}
            threadNames={threadNames}
            onOpen={onOpen}
          />
        )}
      </section>
      {viewer.status !== "none" && (
        <Viewer
          viewer={viewer}
          turn={selected.turn}
          onBack={onBackToResults}
          onNewQuestion={onNewQuestion}
          onRetry={onRetryViewer}
        />
      )}
    </div>
  )
}

type SearchLoaded = {
  query: string
  kind: KindFilter
  attempt: number
  result: SearchLoad
}
type ViewerLoaded = {
  id: string
  attempt: number
  result: ConversationLoad
}

function listState(
  query: string,
  kind: KindFilter,
  attempt: number,
  loaded: SearchLoaded | null
): SearchListState {
  if (!isSearchable(query)) return { status: "empty" }
  if (
    loaded !== null &&
    loaded.query === query &&
    loaded.kind === kind &&
    loaded.attempt === attempt
  ) {
    if (loaded.result.status === "error") return { status: "error" }
    return loaded.result.hits.length === 0
      ? { status: "none", query: query.trim() }
      : { status: "results", hits: loaded.result.hits }
  }
  return {
    status: "searching",
    previous: loaded?.result.status === "ready" ? loaded.result.hits : [],
  }
}

function viewerState(
  id: string | null,
  attempt: number,
  loaded: ViewerLoaded | null
): ViewerState {
  if (id === null) return { status: "none" }
  if (loaded === null || loaded.id !== id || loaded.attempt !== attempt)
    return { status: "loading" }
  return loaded.result.status === "ready"
    ? { status: "ready", conversation: loaded.result.value }
    : { status: loaded.result.status }
}

/** From this width a conversation stands beside the results: `@4xl`, as the classes have it. */
const BESIDE_PX = 896

export function AskSearchView({
  search = "",
  conversation: openedAt = null,
  turn = null,
  threadNames,
  children,
  onOpenAlone,
  onNewQuestion,
}: {
  /** What is searched for, and the conversation and turn that are open, to begin with. */
  search?: string
  conversation?: string | null
  turn?: string | null
  threadNames?: ReadonlyMap<string, string>
  children?: React.ReactNode
  /**
   * Opens a conversation by itself, where there is no room for it beside the results, so that the
   * browser's Back returns to them. Without it the conversation takes their place here.
   */
  onOpenAlone?: (found: {
    search: string
    conversation: string
    turn?: string
  }) => void
  onNewQuestion: () => void
}) {
  const root = React.useRef<HTMLDivElement>(null)
  const offline = useReachability() === "unreachable"
  const [text, setText] = React.useState(search)
  const [query, setQuery] = React.useState(search)
  const [selected, setSelected] = React.useState({
    conversation: openedAt,
    turn,
  })
  const [kind, setKind] = React.useState<KindFilter>("any")
  const [searched, setSearched] = React.useState<SearchLoaded | null>(null)
  const [opened, setOpened] = React.useState<ViewerLoaded | null>(null)
  const [searchAttempt, setSearchAttempt] = React.useState(0)
  const [viewerAttempt, setViewerAttempt] = React.useState(0)

  React.useEffect(() => {
    if (text === query) return
    const timer = window.setTimeout(() => setQuery(text), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [text, query])

  React.useEffect(() => {
    if (!isSearchable(query)) return
    const controller = new AbortController()
    void loadSearch(query, kind, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setSearched({ query, kind, attempt: searchAttempt, result })
    })
    return () => controller.abort()
  }, [query, kind, searchAttempt])

  const { conversation } = selected
  React.useEffect(() => {
    if (conversation === null) return
    const controller = new AbortController()
    void loadConversation(conversation, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setOpened({ id: conversation, attempt: viewerAttempt, result })
    })
    return () => controller.abort()
  }, [conversation, viewerAttempt])

  return (
    <AskSearchScreen
      ref={root}
      text={text}
      kind={kind}
      offline={offline}
      list={listState(query, kind, searchAttempt, searched)}
      viewer={viewerState(conversation, viewerAttempt, opened)}
      selected={selected}
      threadNames={threadNames}
      onText={setText}
      onKind={setKind}
      onClearText={() => setText("")}
      onRetry={() => setSearchAttempt((n) => n + 1)}
      onOpen={({ conversationId, turnId }) => {
        if (
          onOpenAlone !== undefined &&
          (root.current?.clientWidth ?? 0) < BESIDE_PX
        )
          return onOpenAlone({
            search: query,
            conversation: conversationId,
            ...(turnId === undefined ? {} : { turn: turnId }),
          })
        setSelected({ conversation: conversationId, turn: turnId ?? null })
      }}
      onBackToResults={() => setSelected({ conversation: null, turn: null })}
      onNewQuestion={onNewQuestion}
      onRetryViewer={() => setViewerAttempt((n) => n + 1)}
    >
      {children}
    </AskSearchScreen>
  )
}
