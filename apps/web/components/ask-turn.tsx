"use client"

import * as React from "react"
import { TriangleAlert } from "lucide-react"
import type { CoreApiAskResponse } from "@eido/schemas"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@eido/ui/components/card"
import { Separator } from "@eido/ui/components/separator"
import { InjectionFlag } from "@/components/injection-flag"
import { CitationSignalMark } from "@/components/mail-signals"
import {
  answerParts,
  computedFigures,
  FIGURE_LABELS,
  isChatReply,
} from "@/lib/ask"

const REFUSED_FALLBACK =
  "This question needs more context than fits in one pass. Narrow the question."

function CitationMark({ count }: { count: number | undefined }) {
  return count === undefined ? null : <CitationSignalMark count={count} />
}

export function QuestionBubble({ question }: { question: string }) {
  return (
    <Card className="ml-auto max-w-full">
      <CardContent>
        <p
          className="break-words whitespace-pre-wrap"
          aria-label="Your question"
        >
          {question}
        </p>
      </CardContent>
    </Card>
  )
}

function SourceList({
  result,
  signalCounts,
}: {
  result: CoreApiAskResponse
  signalCounts: ReadonlyMap<string, number>
}) {
  return (
    <Card className="min-w-0 self-start">
      <CardHeader>
        <CardTitle>
          <h2>Sources</h2>
        </CardTitle>
      </CardHeader>
      <CardContent>
        {result.citations.length === 0 ? (
          <p className="text-muted-foreground">No cited sources.</p>
        ) : (
          <ul className="flex flex-col gap-4">
            {result.citations.map((citation, index) => (
              <li
                key={`${citation.tag}-${String(index)}`}
                className="flex flex-col gap-2 break-words"
              >
                {index > 0 && <Separator />}
                <div className="flex items-center gap-1.5">
                  <span
                    className="font-mono text-xs"
                    aria-label={`Source ${citation.tag}`}
                  >
                    [{citation.tag}]
                  </span>
                  <InjectionFlag
                    variant="button"
                    injectionSuspected={citation.injectionSuspected}
                    reasons={citation.injectionReasons}
                  />
                  <CitationMark count={signalCounts.get(citation.documentId)} />
                </div>
                <p>{citation.title || citation.sourceRef}</p>
                <p className="text-xs text-muted-foreground">
                  {citation.source}
                  {citation.occurredAt && (
                    <>
                      {" "}
                      ·{" "}
                      <time dateTime={citation.occurredAt}>
                        {new Date(citation.occurredAt).toLocaleDateString(
                          undefined,
                          { year: "numeric", month: "short", day: "numeric" }
                        )}
                      </time>
                    </>
                  )}
                </p>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}

/** A chat reply is a plain card: no figures, coverage or sources, and nothing that names the route. */
function ChatReply({ result }: { result: CoreApiAskResponse }) {
  return (
    <article aria-label="Eido's answer">
      <Card>
        <CardContent>
          <p className="break-words whitespace-pre-wrap">
            {result.status === "refused"
              ? result.reason || REFUSED_FALLBACK
              : result.answer}
          </p>
        </CardContent>
      </Card>
    </article>
  )
}

function SearchReply({
  result,
  signalCounts,
  noMatch,
}: {
  result: CoreApiAskResponse
  signalCounts: ReadonlyMap<string, number>
  noMatch?: string
}) {
  const figures = computedFigures(result)
  const citedDocument = new Map(
    result.citations.map((citation) => [citation.tag, citation.documentId])
  )
  return (
    <>
      <article aria-label="Eido's answer">
        <Card>
          <CardHeader>
            <CardTitle>
              <h2>Answer</h2>
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {result.status === "refused" ? (
              <p>{result.reason || REFUSED_FALLBACK}</p>
            ) : noMatch === undefined ? (
              <p className="break-words whitespace-pre-wrap">
                {answerParts(result).map((part, index) =>
                  part.tag ? (
                    <React.Fragment key={index}>
                      <span
                        className="font-mono text-muted-foreground"
                        aria-label={`Source ${part.tag}`}
                      >
                        {part.text}
                      </span>
                      <CitationMark
                        count={signalCounts.get(
                          citedDocument.get(part.tag) ?? ""
                        )}
                      />
                    </React.Fragment>
                  ) : (
                    <React.Fragment key={index}>{part.text}</React.Fragment>
                  )
                )}
              </p>
            ) : null}
            {(figures.length > 0 || noMatch !== undefined) && (
              <div className="flex flex-col gap-2">
                <Badge variant="secondary" className="self-start">
                  Count from search, not the model
                </Badge>
                {noMatch !== undefined && (
                  <p className="break-words">{noMatch}</p>
                )}
                <dl className="flex flex-wrap gap-x-6 gap-y-2">
                  {figures.map((figure) => (
                    <div key={figure.key}>
                      <dt className="text-xs text-muted-foreground">
                        {FIGURE_LABELS[figure.key]}
                      </dt>
                      <dd className="font-mono font-semibold">
                        {figure.value.toLocaleString()}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
            <p role="status" className="text-sm text-muted-foreground">
              {result.coverage.label}
            </p>
            {result.possiblyTruncated && (
              <Alert>
                <TriangleAlert aria-hidden />
                <AlertDescription>
                  The model may not have read all supplied context. Treat this
                  answer with caution.
                </AlertDescription>
              </Alert>
            )}
          </CardContent>
        </Card>
      </article>
      {noMatch === undefined && (
        <SourceList result={result} signalCounts={signalCounts} />
      )}
    </>
  )
}

/** One reply, by the route that produced it. A turn stored before routing existed has none and reads as a search. */
export function AskReply({
  result,
  signalCounts,
  noMatch,
}: {
  result: CoreApiAskResponse
  signalCounts: ReadonlyMap<string, number>
  /** The no-match sentence for a collection-bound thread: it replaces the answer line and the sources. */
  noMatch?: string
}) {
  return isChatReply(result) ? (
    <ChatReply result={result} />
  ) : (
    <SearchReply
      result={result}
      signalCounts={signalCounts}
      noMatch={noMatch}
    />
  )
}
