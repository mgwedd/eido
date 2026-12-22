"use client"

import * as React from "react"
import { BookOpenText, ChevronRight } from "lucide-react"
import Link from "next/link"
import type { CoreApiBrief } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import { TraceIcon, TraceLine, TraceTitle } from "@eido/ui/components/trace"
import { BriefCitation } from "@/components/brief-citation"
import { MorningBriefSkeleton } from "@/components/skeletons"
import {
  filterRenderableBriefLines,
  formatBriefHeaderMeta,
  deferredExtractionId,
  ledgerObligationUrl,
  type BriefDeferredLine,
  type BriefLine,
  type BriefState,
} from "@/lib/today-brief"
import { requestConfirmCard } from "@/lib/deferred-confirm-card"
import { documentSpanUrl } from "@/lib/today-due-soon"

interface MorningBriefCardProps {
  state: BriefState
  now: Date
  onRetry: () => void
  /** Opens the queue at a pending confirm card (a deferred extraction line). */
  onOpenQueue: (href: string) => void
  /** The session expired while opening a confirm card. */
  onSignedOut: () => void
}

export function MorningBriefCard({
  state,
  now,
  onRetry,
  onOpenQueue,
  onSignedOut,
}: MorningBriefCardProps) {
  const [openingId, setOpeningId] = React.useState<number | null>(null)
  // State lags a second click made before React re-renders; the ref closes that window.
  const opening = React.useRef(false)
  const readyBrief: CoreApiBrief | null =
    state.status === "ready" ? state.brief : null
  const renderableLines = readyBrief
    ? filterRenderableBriefLines(readyBrief.lines)
    : []
  const hasContent = renderableLines.length > 0
  const bodyLines = renderableLines.filter(
    (line): line is Exclude<BriefLine, BriefDeferredLine> =>
      line.kind !== "deferred"
  )
  const deferredLines = renderableLines.filter(
    (line): line is BriefDeferredLine => line.kind === "deferred"
  )

  const openConfirmCard = async (extractionId: number) => {
    if (opening.current) return
    opening.current = true
    setOpeningId(extractionId)
    const outcome = await requestConfirmCard(extractionId)
    opening.current = false
    setOpeningId(null)
    if (outcome.status === "opened") onOpenQueue(outcome.queueHref)
    else if (outcome.status === "unauthenticated") onSignedOut()
  }

  const headerMeta = readyBrief ? formatBriefHeaderMeta(readyBrief, now) : null

  return (
    <Card role="region" aria-labelledby="morning-brief-heading">
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
        <h2
          id="morning-brief-heading"
          className="text-xs font-semibold tracking-wider text-muted-foreground uppercase"
        >
          Morning brief
        </h2>
        {headerMeta ? (
          <span className="text-xs font-normal text-muted-foreground">
            {headerMeta}
          </span>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {state.status === "loading" ? (
          <>
            <p role="status" className="sr-only">
              Loading morning brief…
            </p>
            <MorningBriefSkeleton />
          </>
        ) : null}

        {state.status === "error" ? (
          <>
            <p role="alert" className="text-sm">
              Couldn&apos;t load morning brief.
            </p>
            <Button variant="outline" onClick={onRetry} className="self-start">
              Retry
            </Button>
          </>
        ) : null}

        {(state.status === "empty" ||
          (state.status === "ready" && !hasContent)) && (
          <p role="status" className="text-sm text-muted-foreground">
            No brief yet.
          </p>
        )}

        {state.status === "ready" && hasContent && readyBrief && (
          <>
            {bodyLines.length > 0 ? (
              <p className="text-sm leading-relaxed text-foreground">
                {bodyLines.map((line, idx) => {
                  if (line.kind === "more") {
                    return (
                      <span key={`more-${idx}`} className="inline">
                        {" "}
                        <Link
                          href="/ledger"
                          className="font-medium underline underline-offset-4 hover:text-primary"
                        >
                          {line.text}
                        </Link>
                      </span>
                    )
                  }

                  const spanUrl = documentSpanUrl(
                    line.source.documentId,
                    line.source.span
                  )

                  return (
                    <React.Fragment
                      key={`${line.ledger.type}-${line.ledger.id}-${idx}`}
                    >
                      <span>{line.text}</span>
                      <BriefCitation
                        number={idx + 1}
                        text={line.text}
                        documentId={line.source.documentId}
                        href={spanUrl}
                      />{" "}
                    </React.Fragment>
                  )
                })}
              </p>
            ) : null}
            {deferredLines.length > 0 ? (
              <section
                aria-labelledby="morning-brief-deferred-heading"
                className="flex flex-col gap-1"
              >
                <h3
                  id="morning-brief-deferred-heading"
                  className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase"
                >
                  Deferred
                </h3>
                <ul className="flex flex-col">
                  {deferredLines.map((line) => {
                    const rowClass =
                      "flex w-full items-center gap-3 py-2 text-left text-xs text-foreground hover:text-primary"
                    const extractionId = deferredExtractionId(line)
                    return (
                      <li
                        key={`${line.ledger.type}-${line.ledger.id}`}
                        className="border-b border-border/60 last:border-b-0"
                      >
                        {extractionId !== null ? (
                          <button
                            type="button"
                            disabled={openingId === extractionId}
                            onClick={() => void openConfirmCard(extractionId)}
                            aria-label={`Open confirm card: ${line.text}`}
                            className={`${rowClass} disabled:opacity-60`}
                          >
                            <span className="min-w-0 flex-1">{line.text}</span>
                            <ChevronRight
                              aria-hidden="true"
                              className="size-3.5 shrink-0 text-muted-foreground"
                            />
                          </button>
                        ) : (
                          <Link
                            href={ledgerObligationUrl(line.ledger.id)}
                            aria-label={`Open in Ledger: ${line.text}`}
                            className={rowClass}
                          >
                            <span className="min-w-0 flex-1">{line.text}</span>
                            <ChevronRight
                              aria-hidden="true"
                              className="size-3.5 shrink-0 text-muted-foreground"
                            />
                          </Link>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </section>
            ) : null}
            {readyBrief.coverageLine ? (
              <TraceLine className="items-start text-xs">
                <TraceIcon className="[&_svg]:size-3.5">
                  <BookOpenText />
                </TraceIcon>
                <TraceTitle className="whitespace-normal">
                  {readyBrief.coverageLine}
                </TraceTitle>
              </TraceLine>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  )
}
