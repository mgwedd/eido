"use client"

import * as React from "react"
import Link from "next/link"
import type { CoreApiDocumentType, CoreApiDocumentView } from "@eido/schemas"
import { validateCoreApiDocumentView } from "@eido/schemas"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { AskAbout } from "@/components/ask-about"
import { documentName, waitsForTrash } from "@/components/document-row"
import { DocumentTypeControl } from "@/components/document-type-control"
import {
  CardFoot,
  Facts,
  LinkRow,
  ListNote,
  LoadFailed,
  LoadingRows,
  OpenButton,
  RowLink,
} from "@/components/list-parts"
import { MailSignals } from "@/components/mail-signals"
import { useThingTitle, type ThingSize } from "@/components/things/context"
import { Dot, ThingRow, ThingRows } from "@/components/things/marks"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { askAboutDocument } from "@/lib/ask-about"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  formatDocumentSource,
  formatIngestedDate,
  isLocalFile,
  loadPendingTrashKeys,
  parseFileLocation,
  proposeMoveToTrash,
} from "@/lib/documents"
import { thingHref } from "@/lib/things"
import { tracedFetch } from "@/lib/traced-fetch"
import { documentParams } from "@/lib/viewer-url"

/** The address to go back to, when the document was opened from one on this origin. */
export function validateFromParam(from: string | undefined): string | null {
  if (!from) return null
  // A browser drops tabs and line breaks from an address and reads `\` as `/`.
  if (!/^\/(?!\/)/.test(from) || /[\\\t\n\r]/.test(from)) return null
  return (from.split("?")[0] ?? "").includes(":") ? null : from
}

export interface DocumentViewerProps {
  sha256: string
  start?: number
  end?: number
  page?: number
  line?: number
  from?: string
  size?: ThingSize
}

type DocumentLoad =
  | { status: "not_found" }
  | { status: "unauthenticated" }
  | { status: "error" }
  | { status: "ready"; view: CoreApiDocumentView; spanNotFound: boolean }

type ViewerState = { status: "loading" } | DocumentLoad

type ExtractedField =
  CoreApiDocumentView["extractions"][number]["fields"][number]

/** The facts a card has room for. */
const CARD_FACTS = 4

async function loadDocument(
  sha256: string,
  span: { start: number; end: number } | null,
  signal: AbortSignal
): Promise<DocumentLoad> {
  const read = (query: string) =>
    tracedFetch(`/api/core/documents/${sha256}${query}`, {
      cache: "no-store",
      signal,
    })
  try {
    let response = await read(
      span === null
        ? ""
        : `?start=${String(span.start)}&end=${String(span.end)}`
    )
    // A place past the end of the text: the document still opens, and says so.
    const outside = response.status === 400 && span !== null
    if (outside) response = await read("")
    if (response.status === 401) return { status: "unauthenticated" }
    if (response.status === 404 || response.status === 400)
      return { status: "not_found" }
    if (!response.ok) return { status: "error" }
    const parsed = validateCoreApiDocumentView(await response.json())
    return parsed.ok
      ? {
          status: "ready",
          view: parsed.value,
          spanNotFound:
            outside || (span !== null && parsed.value.highlight === null),
        }
      : { status: "error" }
  } catch {
    return { status: "error" }
  }
}

function formatFieldLabel(field: string): string {
  switch (field) {
    case "party":
      return "Vendor"
    case "amount":
      return "Total"
    case "due_date":
      return "Due date"
    case "action":
      return "Action"
    case "reference_number":
      return "Reference"
    default:
      return field.charAt(0).toUpperCase() + field.slice(1)
  }
}

function formatExtractedValue(field: ExtractedField): string {
  if (
    field.field === "amount" &&
    field.value &&
    typeof field.value === "object" &&
    "amount_minor" in field.value &&
    "currency" in field.value
  ) {
    const val = field.value
    try {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: val.currency,
      }).format(val.amount_minor / 100)
    } catch {
      return `${val.currency} ${(val.amount_minor / 100).toFixed(2)}`
    }
  }
  if (
    field.field === "due_date" &&
    typeof field.value === "string" &&
    field.value
  ) {
    try {
      const d = new Date(
        field.value.includes("T") ? field.value : `${field.value}T00:00:00Z`
      )
      if (!Number.isNaN(d.getTime())) {
        return new Intl.DateTimeFormat("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
          timeZone: "UTC",
        }).format(d)
      }
    } catch {
      // fallback to raw
    }
  }
  return field.raw
}

/** A place in the stored text, from and up to these characters. */
type Passage = { start: number; end: number }

/** The passage an address names: the characters core found, or a whole line given alone. */
function passageOf(
  { highlight, lines }: CoreApiDocumentView,
  line: number | undefined
): Passage | null {
  if (highlight !== null) return highlight
  const named = lines.find((candidate) => candidate.n === line)
  return named === undefined
    ? null
    : { start: named.start, end: named.start + named.text.length }
}

function Lines({
  lines,
  passage,
  markRef,
}: {
  lines: CoreApiDocumentView["lines"]
  passage: Passage | null
  markRef?: React.Ref<HTMLElement>
}) {
  return (
    <div className="text-sm leading-relaxed break-words whitespace-pre-wrap">
      {lines.map(({ n, start, text }) => {
        if (
          passage === null ||
          passage.start >= start + text.length ||
          passage.end <= start
        )
          return (
            <div key={n} className="min-h-5">
              {text}
            </div>
          )
        const from = Math.max(0, passage.start - start)
        const to = Math.min(text.length, passage.end - start)
        const first = passage.start >= start
        return (
          <div key={n} className="min-h-5">
            {text.slice(0, from)}
            <mark
              ref={first ? markRef : undefined}
              className="rounded bg-foreground/15 px-0.5 text-foreground"
            >
              {first ? (
                <span className="sr-only">Referenced passage: </span>
              ) : null}
              {text.slice(from, to)}
            </mark>
            {text.slice(to)}
          </div>
        )
      })}
    </div>
  )
}

/** What was read in the document. Full size also says how sure eido is of each. */
function DocumentFacts({
  view,
  full,
}: {
  view: CoreApiDocumentView
  full: boolean
}) {
  const { document: doc } = view
  const fields = view.extractions.flatMap((extraction) => extraction.fields)
  return (
    <Facts>
      {(full ? fields : fields.slice(0, CARD_FACTS)).map((field, index) => (
        <React.Fragment key={`${field.field}-${String(index)}`}>
          <dt>{formatFieldLabel(field.field)}</dt>
          <dd>
            <span className="font-medium">{formatExtractedValue(field)}</span>
            {full ? (
              <span className="text-muted-foreground">
                {field.line === null ? null : ` · line ${String(field.line)}`}
                {field.verified ? " · verified" : " · unverified"}
              </span>
            ) : field.verified ? null : (
              <span className="text-muted-foreground"> · unverified</span>
            )}
          </dd>
        </React.Fragment>
      ))}
      {full || fields.length === 0 ? (
        <>
          <dt>Business</dt>
          <dd>{doc.entity.name}</dd>
          <dt>From</dt>
          <dd>{formatDocumentSource(doc.source, undefined, doc.mime)}</dd>
          <dt>Added</dt>
          <dd>{formatIngestedDate(doc.ingestedAt)}</dd>
        </>
      ) : null}
    </Facts>
  )
}

/** The bills and documents this one goes with. */
function Linked({ linked }: { linked: CoreApiDocumentView["linked"] }) {
  const bills = linked?.obligations ?? []
  const documents = linked?.documents ?? []
  if (bills.length + documents.length === 0) return null
  return (
    <section aria-labelledby="document-linked">
      <h3 id="document-linked" className="font-medium">
        Goes with
      </h3>
      <ThingRows aria-labelledby="document-linked">
        {bills.map((bill) => (
          <LinkRow key={bill.id}>
            <ThingRow
              title={
                <RowLink
                  href={thingHref("bills", { obligation: String(bill.id) })}
                >
                  {bill.action}
                </RowLink>
              }
              detail={[
                bill.party,
                bill.dueAt === null
                  ? null
                  : `due ${formatIngestedDate(`${bill.dueAt}T12:00:00`)}`,
                bill.status,
              ]
                .filter((part) => part !== null)
                .join(" · ")}
            />
          </LinkRow>
        ))}
        {documents.map((other) => (
          <LinkRow key={other.sha256}>
            <ThingRow
              title={
                <RowLink
                  href={thingHref("document", documentParams(other.sha256))}
                >
                  {documentName(other)}
                </RowLink>
              }
            />
          </LinkRow>
        ))}
      </ThingRows>
    </section>
  )
}

/** Move to Eido Trash: a proposal, which then waits for the owner. Only a file on the Mac has one. */
function TrashButton({ doc }: { doc: CoreApiDocumentView["document"] }) {
  const [waits, setWaits] = React.useState<{ intent?: string } | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  const place = parseFileLocation(doc.source, doc.sourceRef)

  React.useEffect(() => {
    if (!isLocalFile(doc.source)) return
    const controller = new AbortController()
    void loadPendingTrashKeys(controller.signal).then((keys) => {
      if (!controller.signal.aborted && waitsForTrash(doc, keys))
        setWaits((current) => current ?? {})
    })
    return () => controller.abort()
  }, [doc, attempt])
  useRefreshOnReturn(() => setAttempt((n) => n + 1))

  if (place === null) return null
  const move = async () => {
    setBusy(true)
    setError(null)
    const result = await proposeMoveToTrash(place.root, place.path)
    setBusy(false)
    if (result.ok) setWaits({ intent: result.intentId })
    else setError(result.message)
  }
  if (waits !== null)
    return (
      <Link
        href={thingHref(
          "waiting",
          waits.intent === undefined ? {} : { intent: waits.intent }
        )}
        className={buttonVariants({
          variant: "ghost",
          className: "min-h-11 gap-2",
        })}
      >
        <Dot mark="waits" />
        <span role="status">Move to Eido Trash waits for you</span>
      </Link>
    )
  return (
    <>
      <Button
        variant="outline"
        className="min-h-11"
        disabled={busy}
        aria-busy={busy}
        onClick={() => void move()}
      >
        {busy ? "Asking…" : "Move to Eido Trash"}
      </Button>
      {error === null ? null : (
        <p role="alert" className="basis-full text-sm text-destructive">
          Couldn&apos;t ask to move it. {error}
        </p>
      )}
    </>
  )
}

/** One document: what was read in it first, then, full size, its text at the place it was opened for. */
export function DocumentViewer({
  sha256,
  start,
  end,
  page,
  line,
  from,
  size = "full",
}: DocumentViewerProps) {
  const full = size === "full"
  const [state, setState] = React.useState<ViewerState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    const controller = new AbortController()
    void loadDocument(
      sha256,
      start === undefined || end === undefined ? null : { start, end },
      controller.signal
    ).then((next) => {
      if (controller.signal.aborted) return
      if (next.status === "unauthenticated") {
        window.location.replace(
          expiredUnlockUrl(window.location.pathname + window.location.search)
        )
        return
      }
      setState(next)
    })
    return () => controller.abort()
  }, [sha256, start, end, attempt])

  // A stored document never changes, so only a failed read is tried again.
  const failed = state.status === "error"
  useRefreshOnReturn(() => {
    if (failed) setAttempt((n) => n + 1)
  })

  const ready = state.status === "ready"
  const marked = React.useRef<HTMLElement | null>(null)
  React.useEffect(() => {
    if (ready && full)
      marked.current?.scrollIntoView({ behavior: "smooth", block: "center" })
  }, [ready, full])

  const name = ready ? documentName(state.view.document) : null
  useThingTitle(name)

  const handleTypeSaved = React.useCallback((saved: CoreApiDocumentType) => {
    setState((current) =>
      current.status === "ready"
        ? {
            ...current,
            view: {
              ...current.view,
              document: {
                ...current.view.document,
                type: saved.type,
                typeSource: saved.typeSource,
              },
            },
          }
        : current
    )
  }, [])

  if (state.status === "loading" || state.status === "unauthenticated")
    return <LoadingRows label="Loading the document…" rows={full ? 6 : 3} />
  if (state.status === "not_found")
    return <ListNote>This document is not here.</ListNote>
  if (state.status === "error")
    return (
      <LoadFailed
        message="Couldn't load this document."
        onRetry={() => {
          setState({ status: "loading" })
          setAttempt((n) => n + 1)
        }}
      />
    )

  const { view, spanNotFound } = state
  const { document: doc, lines } = view
  const passage = passageOf(view, line)
  const backHref = validateFromParam(from)
  const place =
    page === undefined ? "Referenced passage" : `Page ${String(page)}`
  return (
    <div className="@container flex flex-col gap-4">
      {full && backHref !== null ? (
        <Link
          href={backHref}
          className={buttonVariants({
            variant: "ghost",
            className: "-ml-3 min-h-11 self-start",
          })}
        >
          Back
        </Link>
      ) : null}
      {doc.mime === "message/rfc822" ? (
        <MailSignals sha256={doc.sha256} defaultExpanded={full} />
      ) : null}
      {spanNotFound ? (
        <ListNote>The place this was opened for is not in the text.</ListNote>
      ) : null}
      <div
        className={
          full
            ? "grid items-start gap-6 @3xl:grid-cols-[minmax(0,1fr)_18rem]"
            : undefined
        }
      >
        <div
          className={`flex min-w-0 flex-col gap-4 ${full ? "@3xl:order-2" : ""}`}
        >
          <DocumentFacts view={view} full={full} />
          {full ? (
            <DocumentTypeControl
              sha256={doc.sha256}
              type={doc.type}
              typeSource={doc.typeSource}
              onSaved={handleTypeSaved}
            />
          ) : passage === null ? null : (
            <blockquote aria-label={place} className="border-l-2 pl-3">
              <Lines
                passage={passage}
                lines={lines.filter(
                  ({ start: from_, text }) =>
                    from_ < passage.end && from_ + text.length > passage.start
                )}
              />
            </blockquote>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <AskAbout
              start={(signal) =>
                askAboutDocument(
                  { sha256: doc.sha256, name: documentName(doc) },
                  signal
                )
              }
            />
            <TrashButton doc={doc} />
            {full ? (
              <a
                href={`/api/core/documents/${doc.sha256}/blob`}
                download
                className={buttonVariants({
                  variant: "outline",
                  className: "min-h-11",
                })}
              >
                Download
              </a>
            ) : null}
          </div>
          {full ? <Linked linked={view.linked} /> : null}
        </div>
        {full ? (
          <section
            aria-label="Document text"
            className="min-w-0 rounded-xl border p-4 @xl:p-6"
          >
            {passage !== null && page !== undefined ? (
              <p className="pb-2 text-sm text-muted-foreground">{place}</p>
            ) : null}
            {lines.length === 0 ? (
              <p className="py-10 text-center text-sm text-muted-foreground">
                There is no text to show for this file.
              </p>
            ) : (
              <Lines lines={lines} passage={passage} markRef={marked} />
            )}
          </section>
        ) : null}
      </div>
      {full ? null : (
        <CardFoot>
          <OpenButton
            kind="document"
            params={documentParams(sha256, { start, end, page, line })}
          >
            Read all
          </OpenButton>
        </CardFoot>
      )}
    </div>
  )
}
