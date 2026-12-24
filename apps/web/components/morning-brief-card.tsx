"use client"

import * as React from "react"
import { BookOpenText, ChevronRight } from "lucide-react"
import Link from "next/link"
import type { CoreApiBrief } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemTitle,
} from "@eido/ui/components/item"
import { TraceIcon, TraceLine, TraceTitle } from "@eido/ui/components/trace"
import { BriefCitation } from "@/components/brief-citation"
import { MorningBriefSkeleton } from "@/components/skeletons"
import { useNotPaid } from "@/hooks/use-looks-paid"
import {
  filterRenderableBriefLines,
  formatBriefHeaderMeta,
  confirmExtractionId,
  briefLineHref,
  type BriefDeferredLine,
  type BriefItemLine,
  type BriefMoreLine,
  type BriefState,
} from "@/lib/today-brief"
import { looksPaidNote, notPaidKey } from "@/lib/looks-paid"
import { requestConfirmCard } from "@/lib/deferred-confirm-card"
import { documentSpanUrl } from "@/lib/today-due-soon"

interface MorningBriefCardProps {
  state: BriefState
  now: Date
  /** The owner's time zone, for the time it was made; absent, this device's. */
  timeZone?: string
  onRetry: () => void
  /** Opens the queue at a pending confirm card (an extraction line). */
  onOpenQueue: (href: string) => void
  /** The session expired while opening a confirm card. */
  onSignedOut: () => void
}

/** Why pressing an extraction line did not lead to its confirm card. */
function NotOpened({ status }: { status: "confirmed" | "failed" }) {
  return status === "confirmed" ? (
    <p role="status" className="text-xs text-muted-foreground">
      Already confirmed
    </p>
  ) : (
    <p role="alert" className="text-xs text-destructive">
      Couldn&apos;t open it. Try again.
    </p>
  )
}

export function MorningBriefCard({
  state,
  now,
  timeZone,
  onRetry,
  onOpenQueue,
  onSignedOut,
}: MorningBriefCardProps) {
  const [openingId, setOpeningId] = React.useState<number | null>(null)
  const [notOpened, setNotOpened] = React.useState<{
    id: number
    status: "confirmed" | "failed"
  } | null>(null)
  // State lags a second click made before React re-renders; the ref closes that window.
  const opening = React.useRef(false)
  const notPaid = useNotPaid()
  /** The line, and that its bill looks paid, unless the owner said it is not. */
  const textOf = (line: BriefItemLine | BriefMoreLine | BriefDeferredLine) =>
    line.kind === "more" ||
    line.looksPaid === undefined ||
    notPaid.includes(notPaidKey(line.ledger.id, line.looksPaid))
      ? line.text
      : `${line.text} · ${looksPaidNote(line.looksPaid, now)}`
  const readyBrief: CoreApiBrief | null =
    state.status === "ready" ? state.brief : null
  const renderableLines = readyBrief
    ? filterRenderableBriefLines(readyBrief.lines)
    : []
  const hasContent = renderableLines.length > 0
  const bodyLines = renderableLines.filter(
    (line): line is BriefItemLine | BriefMoreLine =>
      line.kind !== "deferred" && !(line.kind === "more" && line.deferred)
  )
  const deferredLines = renderableLines.filter(
    (line): line is BriefDeferredLine | BriefMoreLine =>
      line.kind === "deferred" || (line.kind === "more" && !!line.deferred)
  )

  const openConfirmCard = async (extractionId: number) => {
    if (opening.current) return
    opening.current = true
    setOpeningId(extractionId)
    setNotOpened(null)
    const outcome = await requestConfirmCard(extractionId)
    opening.current = false
    setOpeningId(null)
    if (outcome.status === "opened") onOpenQueue(outcome.queueHref)
    else if (outcome.status === "unauthenticated") onSignedOut()
    else setNotOpened({ id: extractionId, status: outcome.status })
  }

  const headerMeta = readyBrief
    ? formatBriefHeaderMeta(readyBrief, now, timeZone)
    : null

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
            {readyBrief?.coverageLine || "No brief yet."}
          </p>
        )}

        {state.status === "ready" && hasContent && readyBrief && (
          <>
            {bodyLines.length > 0 ? (
              <ItemGroup aria-label="Brief items" className="gap-0!">
                {bodyLines.map((line, idx) => {
                  const href = briefLineHref(line)
                  const extractionId = confirmExtractionId(line)
                  return (
                    <Item
                      role="listitem"
                      size="xs"
                      className="flex-nowrap px-0"
                      key={
                        line.kind === "more"
                          ? "more"
                          : `${line.ledger.type}-${line.ledger.id}`
                      }
                    >
                      <ItemContent className="min-w-0">
                        <ItemTitle className="line-clamp-none block w-full font-normal">
                          {extractionId !== null ? (
                            <Button
                              variant="link"
                              className="h-auto min-h-11 max-w-full justify-start p-0 text-left font-normal whitespace-normal text-foreground md:min-h-0"
                              disabled={openingId === extractionId}
                              onClick={() => void openConfirmCard(extractionId)}
                              aria-label={`Open confirm card: ${line.text}`}
                            >
                              {line.text}
                            </Button>
                          ) : href === null ? (
                            textOf(line)
                          ) : (
                            <Link
                              href={href}
                              className="hover:underline hover:underline-offset-4"
                            >
                              {textOf(line)}
                            </Link>
                          )}
                        </ItemTitle>
                        {extractionId !== null &&
                        notOpened?.id === extractionId ? (
                          <NotOpened status={notOpened.status} />
                        ) : null}
                      </ItemContent>
                      {line.kind === "more" ? null : (
                        <ItemActions>
                          <BriefCitation
                            number={idx + 1}
                            text={line.text}
                            documentId={line.source.documentId}
                            href={documentSpanUrl(
                              line.source.documentId,
                              line.source.span
                            )}
                          />
                        </ItemActions>
                      )}
                    </Item>
                  )
                })}
              </ItemGroup>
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
                <ItemGroup className="gap-0!">
                  {deferredLines.map((line) => {
                    const extractionId = confirmExtractionId(line)
                    const href = briefLineHref(line)
                    const content = (
                      <>
                        <ItemContent className="min-w-0">
                          <ItemTitle className="line-clamp-none block w-full text-xs font-normal">
                            {textOf(line)}
                          </ItemTitle>
                        </ItemContent>
                        <ItemActions>
                          <ChevronRight
                            aria-hidden="true"
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                        </ItemActions>
                      </>
                    )
                    return (
                      <div
                        role="listitem"
                        key={
                          line.kind === "more"
                            ? "more"
                            : `${line.ledger.type}-${line.ledger.id}`
                        }
                      >
                        {extractionId !== null ? (
                          <Item
                            size="xs"
                            className="cursor-pointer flex-nowrap px-0 text-left hover:bg-muted disabled:opacity-60"
                            render={
                              <button
                                type="button"
                                disabled={openingId === extractionId}
                                onClick={() =>
                                  void openConfirmCard(extractionId)
                                }
                                aria-label={`Open confirm card: ${line.text}`}
                              />
                            }
                          >
                            {content}
                          </Item>
                        ) : href !== null ? (
                          <Item
                            size="xs"
                            className="flex-nowrap px-0"
                            render={
                              <Link
                                href={href}
                                aria-label={`Open ${href === "/ledger/replies" ? "replies" : "in Ledger"}: ${textOf(line)}`}
                              />
                            }
                          >
                            {content}
                          </Item>
                        ) : null}
                        {extractionId !== null &&
                        notOpened?.id === extractionId ? (
                          <NotOpened status={notOpened.status} />
                        ) : null}
                      </div>
                    )
                  })}
                </ItemGroup>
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
