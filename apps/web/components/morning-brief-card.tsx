"use client"

import * as React from "react"
import Link from "next/link"

import { Button } from "@eido/ui/components/button"
import { BriefCitation } from "@/components/brief-citation"
import { DaySection, DaySkeleton, ReadProblem } from "@/components/day-section"
import { useOpenThing } from "@/components/things/context"
import { ProblemLine } from "@/components/trace-lines"
import { useNotPaid } from "@/hooks/use-looks-paid"
import { signedOut } from "@/hooks/use-read"
import { requestConfirmCard } from "@/lib/deferred-confirm-card"
import { looksPaidNote, notPaidKey } from "@/lib/looks-paid"
import { thingHref } from "@/lib/things"
import {
  briefLineHref,
  confirmExtractionId,
  filterRenderableBriefLines,
  formatBriefHeaderMeta,
  type BriefLine,
  type BriefState,
} from "@/lib/today-brief"
import { documentSpanUrl } from "@/lib/today-due-soon"

/** Overdue lines a card shows. */
const CARD_LINES = 2

const isDeferred = (line: BriefLine): boolean =>
  line.kind === "deferred" || (line.kind === "more" && line.deferred === true)

const keyOf = (line: BriefLine): string =>
  line.kind === "more" ? "more" : `${line.ledger.type}-${line.ledger.id}`

/**
 * One line of the brief. It opens what it is about: the bill, the replies, or the card that asks
 * the owner to confirm a detail, which core makes on request.
 */
function Line({
  line,
  number,
  now,
}: {
  line: BriefLine
  /** The number of its citation. */
  number: number
  now: Date
}) {
  const open = useOpenThing()
  const notPaid = useNotPaid()
  const [asked, setAsked] = React.useState<
    "no" | "opening" | "confirmed" | "failed"
  >("no")
  // State lags a second press made before React renders again; the ref closes that window.
  const opening = React.useRef(false)
  const href = briefLineHref(line)
  const extractionId = confirmExtractionId(line)
  const text =
    line.kind === "more" ||
    line.looksPaid === undefined ||
    notPaid.includes(notPaidKey(line.ledger.id, line.looksPaid))
      ? line.text
      : `${line.text} · ${looksPaidNote(line.looksPaid, now)}`

  const confirm = async (id: number) => {
    if (opening.current) return
    opening.current = true
    setAsked("opening")
    const outcome = await requestConfirmCard(id)
    opening.current = false
    if (outcome.status === "unauthenticated") return signedOut()
    setAsked(outcome.status === "opened" ? "no" : outcome.status)
    if (outcome.status === "opened")
      open("waiting", { intent: outcome.intentId })
  }

  return (
    <li className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        {extractionId !== null ? (
          <Button
            variant="link"
            className="h-auto min-h-11 max-w-full justify-start p-0 text-left text-base font-normal whitespace-normal text-foreground"
            disabled={asked === "opening"}
            onClick={() => void confirm(extractionId)}
          >
            {text}
          </Button>
        ) : href === null ? (
          <span className="flex min-h-11 items-center">{text}</span>
        ) : (
          <Link
            href={href}
            className="flex min-h-11 items-center underline-offset-4 hover:underline"
          >
            {text}
          </Link>
        )}
        {asked === "confirmed" ? (
          <p role="status" className="text-sm text-muted-foreground">
            Already confirmed
          </p>
        ) : asked === "failed" ? (
          <ProblemLine>Couldn&apos;t open it. Try again.</ProblemLine>
        ) : null}
      </div>
      {"source" in line ? (
        <BriefCitation
          number={number}
          text={line.text}
          documentId={line.source.documentId}
          href={documentSpanUrl(line.source.documentId, line.source.span)}
        />
      ) : null}
    </li>
  )
}

function Lines({
  lines,
  label,
  now,
}: {
  lines: readonly BriefLine[]
  label: string
  now: Date
}) {
  return (
    <ul aria-label={label} className="flex flex-col">
      {lines.map((line, index) => (
        <Line key={keyOf(line)} line={line} number={index + 1} now={now} />
      ))}
    </ul>
  )
}

interface MorningBriefProps {
  state: BriefState
  now: Date
  /** The owner's time zone, for the time it was made; absent, this device's. */
  timeZone?: string
  onRetry: () => void
}

/** What the brief warns of, on a card: what is overdue, but for the bill the card already names. */
export function MorningBriefWarnings({
  state,
  now,
  bill,
}: Pick<MorningBriefProps, "state" | "now"> & { bill: number | undefined }) {
  if (state.status !== "ready") return null
  const overdue = filterRenderableBriefLines(state.brief.lines).filter(
    (line) =>
      line.kind === "overdue" &&
      !(line.ledger.type === "obligation" && line.ledger.id === String(bill))
  )
  if (overdue.length === 0) return null
  const hidden = overdue.length - CARD_LINES
  return (
    <div className="flex flex-col border-t pt-2">
      <Lines
        lines={overdue.slice(0, CARD_LINES)}
        label="Overdue in the morning brief"
        now={now}
      />
      {hidden > 0 ? (
        <Link
          href={thingHref("day", {}, { full: true })}
          className="inline-flex min-h-11 items-center self-start text-sm underline underline-offset-4"
        >
          {`${String(hidden)} more overdue`}
        </Link>
      ) : null}
    </div>
  )
}

/** The whole brief, with when it was made, what was put off and what was read for it. */
export function MorningBriefSection({
  state,
  now,
  timeZone,
  onRetry,
}: MorningBriefProps) {
  const brief = state.status === "ready" ? state.brief : null
  const lines = brief === null ? [] : filterRenderableBriefLines(brief.lines)
  const body = lines.filter((line) => !isDeferred(line))
  const deferred = lines.filter(isDeferred)
  return (
    <DaySection
      title="Morning brief"
      aside={
        brief === null ? null : (
          <span className="text-sm text-muted-foreground">
            {formatBriefHeaderMeta(brief, now, timeZone)}
          </span>
        )
      }
    >
      {state.status === "loading" ? (
        <>
          <p role="status" className="sr-only">
            Loading morning brief…
          </p>
          <DaySkeleton rows={2} />
        </>
      ) : null}
      {state.status === "error" ? (
        <ReadProblem text="Couldn't load morning brief." onRetry={onRetry} />
      ) : null}
      {state.status === "empty" || (brief !== null && lines.length === 0) ? (
        <p role="status" className="text-sm text-muted-foreground">
          {brief?.coverageLine || "No brief yet."}
        </p>
      ) : null}
      {body.length > 0 ? (
        <Lines lines={body} label="Brief items" now={now} />
      ) : null}
      {deferred.length > 0 ? (
        <>
          <h4 className="pt-1 text-sm text-muted-foreground">Put off</h4>
          <Lines lines={deferred} label="Put off" now={now} />
        </>
      ) : null}
      {brief !== null && lines.length > 0 && brief.coverageLine ? (
        <p className="text-sm text-muted-foreground">{brief.coverageLine}</p>
      ) : null}
    </DaySection>
  )
}
