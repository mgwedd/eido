"use client"

import * as React from "react"
import Link from "next/link"
import { BookOpenText, Library, TriangleAlert } from "lucide-react"
import type { CoreApiAskResponse } from "@eido/schemas"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Bubble, BubbleContent } from "@eido/ui/components/bubble"
import { Button } from "@eido/ui/components/button"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@eido/ui/components/hover-card"
import { Message, MessageContent } from "@eido/ui/components/message"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@eido/ui/components/trace"
import { InfoTip } from "@/components/info-tip"
import { InjectionFlag } from "@/components/injection-flag"
import { CitationSignalMark } from "@/components/mail-signals"
import {
  answerParts,
  cardPointer,
  computedFigures,
  FIGURE_LABELS,
  flaggedSources,
  isChatReply,
  memoryNoteIn,
  NOTE_ADDRESS,
  readersWords,
  sourceCountLabel,
  type AnswerReaders,
} from "@/lib/ask"
import { formatSourceLabel } from "@/lib/documents"
import { INJECTION_CHIP_LABEL, isInjectionSuspected } from "@/lib/injection"
import { phishingChipLabel } from "@/lib/mail-signals"
import { isThingKind, thingHref, thingOf } from "@/lib/things"

type Citation = CoreApiAskResponse["citations"][number]

const REFUSED_FALLBACK =
  "That is more than eido can read at once. Ask about less."

function CitationMark({ count }: { count: number | undefined }) {
  return count === undefined ? null : <CitationSignalMark count={count} />
}

/** The owner's turn. */
export function QuestionBubble({ question }: { question: string }) {
  return (
    <Message align="end">
      <MessageContent>
        <Bubble align="end" variant="muted">
          <BubbleContent
            className="text-base whitespace-pre-wrap"
            aria-label="Your question"
          >
            {question}
          </BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  )
}

/** What eido says of memories, where the address of a card opens it. Only core writes one. */
export function MemoryNote({ text }: { text: string }) {
  // Split on a group: every second piece is the card it names.
  return text.split(NOTE_ADDRESS).map((piece, index) =>
    index % 2 === 0 || !isThingKind(piece) ? (
      <React.Fragment key={index}>{piece}</React.Fragment>
    ) : (
      <React.Fragment key={index}>
        (
        <Link
          href={thingHref(piece)}
          aria-label={`Open ${thingOf(piece).title}`}
          className="underline underline-offset-4"
        >
          Open
        </Link>
        )
      </React.Fragment>
    )
  )
}

/**
 * An answer's words, as plain text: no Markdown, so nothing in them loads a picture or leads
 * anywhere. Two things do: eido's own sentence about where a setting is changed opens that card, and
 * so does what it says of memories at the end. `note` is that part, where core sent it apart.
 */
function AnswerText({
  text,
  note,
  ...from
}: { text: string; note?: string } & Parameters<typeof cardPointer>[1]) {
  const own = note ?? memoryNoteIn(text, from)
  if (own !== undefined && text.endsWith(own))
    return (
      <>
        {text.slice(0, -own.length)}
        <MemoryNote text={own} />
      </>
    )
  const pointer = cardPointer(text, from)
  if (pointer === undefined) return text
  return (
    <>
      {pointer.before}
      <Link
        href={thingHref(pointer.kind)}
        aria-label={`Open ${thingOf(pointer.kind).title}`}
        className="underline underline-offset-4"
      >
        Open
      </Link>
      {pointer.after}
    </>
  )
}

/** "Anthropic read 3 items for this answer.", or that nothing left the Mac. */
function WrittenBy({
  cites,
  answered,
  ...readers
}: AnswerReaders & {
  /** It says something about the owner's own items, so where they were read matters. */
  cites: boolean
  answered: boolean
}) {
  const words = readersWords(readers, { cites, answered })
  if (words === undefined) return null
  const model = readers.readBy?.model
  return (
    <p className="flex items-center gap-1 text-xs text-muted-foreground">
      {words}
      {model === undefined ? null : (
        <InfoTip label="Which model wrote this">{`It was ${model}.`}</InfoTip>
      )}
    </p>
  )
}

/** Eido's turn as text alone: a chat reply, or an answer core stored without its sources. */
export function PlainReply({
  text,
  cites = false,
  route,
  readBy,
  alsoAsked,
  children,
}: AnswerReaders & {
  text: string
  /** It was written from the owner's own items. */
  cites?: boolean
  route?: CoreApiAskResponse["route"]
  children?: React.ReactNode
}) {
  return (
    <Message>
      <MessageContent className="gap-3">
        <article aria-label="eido's answer">
          <p className="text-base leading-relaxed whitespace-pre-wrap">
            <AnswerText
              text={text}
              route={route}
              readBy={readBy}
              cites={cites}
            />
          </p>
        </article>
        <WrittenBy
          readBy={readBy}
          alsoAsked={alsoAsked}
          cites={cites}
          answered={text !== ""}
        />
        {children}
      </MessageContent>
    </Message>
  )
}

function CitationMeta({ citation }: { citation: Citation }) {
  return (
    <>
      {formatSourceLabel(citation.source)}
      {citation.occurredAt && (
        <>
          {" "}
          ·{" "}
          <time dateTime={citation.occurredAt}>
            {new Date(citation.occurredAt).toLocaleDateString(undefined, {
              year: "numeric",
              month: "short",
              day: "numeric",
            })}
          </time>
        </>
      )}
    </>
  )
}

/** A checked citation in the sentence: its source on hover or focus, its row in the list on press. */
function InlineCitation({
  citation,
  signalCount,
  onShow,
}: {
  citation: Citation
  signalCount: number | undefined
  onShow: () => void
}) {
  return (
    <HoverCard>
      <HoverCardTrigger
        delay={100}
        closeDelay={100}
        render={
          <Button
            variant="secondary"
            size="xs"
            // A small mark with 44 px to press, and no more to the sides: two can stand together.
            className="relative mx-0.5 h-5 px-1.5 align-baseline font-mono after:absolute after:-inset-x-0.5 after:-inset-y-3.25"
          />
        }
        aria-label={`Source ${citation.tag}`}
        onClick={onShow}
      >
        {citation.tag}
      </HoverCardTrigger>
      <HoverCardContent className="flex w-64 flex-col gap-1">
        <p className="font-medium break-words">
          {citation.title || formatSourceLabel(citation.source)}
        </p>
        <p className="text-xs text-muted-foreground">
          <CitationMeta citation={citation} />
        </p>
        {isInjectionSuspected({
          injectionSuspected: citation.injectionSuspected,
          reasons: citation.injectionReasons,
        }) && (
          <p className="text-xs font-medium text-status-warn">
            {INJECTION_CHIP_LABEL}
          </p>
        )}
        {signalCount !== undefined && (
          <p className="text-xs font-medium text-status-warn">
            {phishingChipLabel(signalCount)}
          </p>
        )}
      </HoverCardContent>
    </HoverCard>
  )
}

/** The mails, events and files an answer cites. It opens with the answer, and a closed list still says how many carry a warning. */
function Sources({
  citations,
  signalCounts,
  open,
  onOpenChange,
  rowRef,
}: {
  citations: readonly Citation[]
  signalCounts: ReadonlyMap<string, number>
  open: boolean
  onOpenChange: (open: boolean) => void
  rowRef: (tag: string, row: HTMLLIElement | null) => void
}) {
  const flagged = flaggedSources(citations, signalCounts)
  const icon = (
    <TraceIcon>
      <Library />
    </TraceIcon>
  )
  return (
    <section aria-label="Sources">
      <Trace>
        {citations.length === 0 ? (
          <TraceLine>
            {icon}
            <TraceTitle>No sources.</TraceTitle>
          </TraceLine>
        ) : (
          <TraceCollapsible open={open} onOpenChange={onOpenChange}>
            <TraceCollapsibleTrigger className="min-h-11 md:min-h-0">
              <TraceLine>
                {icon}
                <TraceTitle>{sourceCountLabel(citations.length)}</TraceTitle>
                {flagged > 0 && (
                  <TraceDescription className="text-status-warn">
                    {flagged} flagged
                  </TraceDescription>
                )}
              </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              <ul className="flex flex-col gap-2">
                {citations.map((citation, index) => (
                  <li
                    key={`${citation.tag}-${String(index)}`}
                    ref={(row) => rowRef(citation.tag, row)}
                    tabIndex={-1}
                    className="flex items-start gap-1.5 rounded-lg outline-none focus:bg-muted"
                  >
                    <TraceLine className="items-baseline">
                      <span
                        className="font-mono text-xs"
                        aria-label={`Source ${citation.tag}`}
                      >
                        [{citation.tag}]
                      </span>
                      {/* The date drops under a long title instead of squeezing it. */}
                      <span className="flex min-w-0 flex-wrap gap-x-2">
                        <TraceTitle className="whitespace-normal text-foreground">
                          {citation.title || formatSourceLabel(citation.source)}
                        </TraceTitle>
                        <TraceDescription className="text-muted-foreground">
                          <CitationMeta citation={citation} />
                        </TraceDescription>
                      </span>
                    </TraceLine>
                    <InjectionFlag
                      variant="button"
                      injectionSuspected={citation.injectionSuspected}
                      reasons={citation.injectionReasons}
                    />
                    <CitationMark
                      count={signalCounts.get(citation.documentId)}
                    />
                  </li>
                ))}
              </ul>
            </TraceCollapsibleContent>
          </TraceCollapsible>
        )}
      </Trace>
    </section>
  )
}

/** How much of what the search found was read, over the counts it took. */
function SearchTrace({ result }: { result: CoreApiAskResponse }) {
  const figures = computedFigures(result)
  const line = (
    <TraceLine className="items-start">
      <TraceIcon className="mt-0.5">
        <BookOpenText />
      </TraceIcon>
      {/* Core writes it as the rest of a sentence. */}
      <TraceTitle className="whitespace-normal first-letter:uppercase">
        {result.coverage.label}
      </TraceTitle>
    </TraceLine>
  )
  return (
    <Trace>
      {figures.length === 0 ? (
        <div role="status">{line}</div>
      ) : (
        <TraceCollapsible>
          <div role="status">
            <TraceCollapsibleTrigger className="min-h-11 md:min-h-0">
              {line}
            </TraceCollapsibleTrigger>
          </div>
          <TraceCollapsibleContent className="flex items-start gap-2">
            <dl className="flex flex-wrap gap-x-6 gap-y-2">
              {figures.map((figure) => (
                <div key={figure.key}>
                  <dt className="text-xs">{FIGURE_LABELS[figure.key]}</dt>
                  <dd className="font-mono font-semibold text-foreground">
                    {figure.value.toLocaleString()}
                  </dd>
                </div>
              ))}
            </dl>
            <InfoTip label="Where these counts come from">
              The search counted these, not the model.
            </InfoTip>
          </TraceCollapsibleContent>
        </TraceCollapsible>
      )}
    </Trace>
  )
}

function SearchReply({
  result,
  signalCounts,
  noMatch,
  children,
}: {
  result: CoreApiAskResponse
  signalCounts: ReadonlyMap<string, number>
  noMatch?: string
  children?: React.ReactNode
}) {
  const [open, setOpen] = React.useState(true)
  const rows = React.useRef(new Map<string, HTMLLIElement>())
  // The source a pressed citation asked for: a closed list has to open before its row can take focus.
  const wanted = React.useRef<string>(undefined)
  const rowRef = React.useCallback((tag: string, row: HTMLLIElement | null) => {
    if (row === null) {
      rows.current.delete(tag)
      return
    }
    rows.current.set(tag, row)
    if (wanted.current === tag) {
      wanted.current = undefined
      row.focus()
    }
  }, [])
  const show = (tag: string) => {
    const row = rows.current.get(tag)
    if (row) row.focus()
    else wanted.current = tag
    setOpen(true)
  }
  const byTag = new Map(
    result.citations.map((citation) => [citation.tag, citation])
  )
  return (
    <Message>
      <MessageContent className="gap-3">
        <article
          aria-label="eido's answer"
          className="flex min-w-0 flex-col gap-3"
        >
          <p className="text-base leading-relaxed whitespace-pre-wrap">
            {result.status === "refused" ? (
              <AnswerText
                text={result.reason || REFUSED_FALLBACK}
                note={result.memoryNote}
                cites
              />
            ) : noMatch !== undefined ? (
              <>
                {noMatch}
                {result.memoryNote !== undefined && (
                  <MemoryNote text={`\n\n${result.memoryNote}`} />
                )}
              </>
            ) : (
              answerParts(result).map((part, index) => {
                const citation =
                  part.tag === undefined ? undefined : byTag.get(part.tag)
                return citation === undefined ? (
                  <AnswerText
                    key={index}
                    text={part.text}
                    note={result.memoryNote}
                    route={result.route}
                    readBy={result.readBy}
                    cites={result.citations.length > 0}
                  />
                ) : (
                  <React.Fragment key={index}>
                    <InlineCitation
                      citation={citation}
                      signalCount={signalCounts.get(citation.documentId)}
                      onShow={() => show(citation.tag)}
                    />
                    <CitationMark
                      count={signalCounts.get(citation.documentId)}
                    />
                  </React.Fragment>
                )
              })
            )}
          </p>
          <SearchTrace result={result} />
          {result.possiblyTruncated && (
            <Alert>
              <TriangleAlert aria-hidden />
              <AlertDescription>
                eido may not have read everything for this.
              </AlertDescription>
            </Alert>
          )}
        </article>
        {noMatch === undefined && (
          <Sources
            citations={result.citations}
            signalCounts={signalCounts}
            open={open}
            onOpenChange={setOpen}
            rowRef={rowRef}
          />
        )}
        <WrittenBy
          readBy={result.readBy}
          alsoAsked={result.alsoAsked}
          cites={result.citations.length > 0}
          answered={result.status !== "refused"}
        />
        {children}
      </MessageContent>
    </Message>
  )
}

/** One reply, by the route that produced it. A turn stored before routing existed has none and reads as a search. */
export function AskReply({
  result,
  signalCounts,
  noMatch,
  children,
}: {
  result: CoreApiAskResponse
  signalCounts: ReadonlyMap<string, number>
  /** The no-match sentence for a collection-bound thread: it replaces the answer line and the sources. */
  noMatch?: string
  /** What the reply offers next, under its sources. */
  children?: React.ReactNode
}) {
  return isChatReply(result) ? (
    <PlainReply
      text={
        result.status === "refused"
          ? result.reason || REFUSED_FALLBACK
          : result.answer
      }
      route={result.route}
      readBy={result.readBy}
      alsoAsked={result.alsoAsked}
    >
      {children}
    </PlainReply>
  ) : (
    <SearchReply result={result} signalCounts={signalCounts} noMatch={noMatch}>
      {children}
    </SearchReply>
  )
}
