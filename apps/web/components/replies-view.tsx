"use client"

import * as React from "react"
import Link from "next/link"
import { Button, buttonVariants } from "@eido/ui/components/button"
import {
  BusinessFilter,
  CardFoot,
  LinkRow,
  ListNote,
  LoadFailed,
  LoadingRows,
  OpenButton,
  RowActions,
  RowLink,
} from "@/components/list-parts"
import { useReachability } from "@/components/reachability"
import { useThingTitle, type ThingSize } from "@/components/things/context"
import { Dot, ThingRow, ThingRows } from "@/components/things/marks"
import { useBusinesses } from "@/hooks/use-businesses"
import { useCardKeys } from "@/hooks/use-card-keys"
import {
  useObligationMarks,
  type ObligationMarks,
} from "@/hooks/use-obligation-marks"
import { usePages } from "@/hooks/use-pages"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { loadConnectors, type Connector } from "@/lib/connectors"
import { loadLedgerObligations, type ObligationItem } from "@/lib/ledger"
import {
  draftFailureMessage,
  getPartialCoverageNotice,
  getReplySubject,
  moveRowFocus,
  requestDraftReply,
  resolveFailureMessage,
  sortReplies,
  waitedText,
  type DraftReplyState,
} from "@/lib/replies"
import { thingHref } from "@/lib/things"
import { documentParams, intentParams } from "@/lib/viewer-url"

const CARD_ROWS = 5
/** The most core sends at once. */
const MOST_ROWS = 200

/** The mail connectors, for the line that says whose threads are missing. */
function useMailConnectors(): readonly Connector[] {
  const [connectors, setConnectors] = React.useState<readonly Connector[]>([])
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    void loadConnectors(controller.signal).then(
      (result) => {
        if (result.status === "ready" && !controller.signal.aborted)
          setConnectors(result.connectors)
      },
      () => undefined
    )
    return () => controller.abort()
  }, [attempt])
  useRefreshOnReturn(() => setAttempt((n) => n + 1))
  return connectors
}

/** The drafts asked for here, by obligation. */
function useDrafts() {
  const [drafts, setDrafts] = React.useState<
    ReadonlyMap<number, DraftReplyState>
  >(new Map())
  // A ref, so a second press in the same tick finds the request in flight.
  const inFlight = React.useRef(new Set<number>())
  const draft = (row: ObligationItem) => {
    if (
      row.hasDraftIntent ||
      drafts.get(row.id)?.status === "saved" ||
      inFlight.current.has(row.id)
    )
      return
    inFlight.current.add(row.id)
    const set = (state: DraftReplyState) =>
      setDrafts((current) => new Map(current).set(row.id, state))
    set({ status: "pending" })
    void requestDraftReply(row.id).then((outcome) => {
      inFlight.current.delete(row.id)
      set(
        outcome.status === "saved"
          ? { status: "saved", activityHref: outcome.activityHref }
          : { status: "failed", reason: outcome.reason }
      )
    })
  }
  return { drafts, draft }
}

/** Draft, then the way to the draft it wrote. */
function DraftButton({
  row,
  state,
  offline,
  onDraft,
}: {
  row: ObligationItem
  state: DraftReplyState | undefined
  offline: boolean
  onDraft: () => void
}) {
  const saved = state?.status === "saved" || row.hasDraftIntent === true
  const pending = state?.status === "pending"
  return (
    <>
      {saved ? (
        <Link
          href={thingHref(
            "done",
            state?.status === "saved" ? intentParams(state.activityHref) : {}
          )}
          className={buttonVariants({
            variant: "ghost",
            className: "min-h-11",
          })}
        >
          <span role="status">Draft saved</span>
        </Link>
      ) : (
        <Button
          variant="outline"
          className="min-h-11"
          disabled={offline || pending}
          aria-busy={pending}
          aria-label={`Draft a reply to ${row.party ?? "Unknown"}`}
          title={offline ? "Unavailable offline" : undefined}
          onClick={onDraft}
        >
          {pending ? "Drafting…" : "Draft"}
        </Button>
      )}
      {pending ? (
        <span role="status" className="sr-only">
          Drafting reply…
        </span>
      ) : null}
    </>
  )
}

function ReplyRow({
  row,
  now,
  marks,
  offline,
  drafting,
}: {
  row: ObligationItem
  now: Date
  marks: ObligationMarks
  offline: boolean
  /** Only a reply the owner owes can be drafted. */
  drafting?: { state: DraftReplyState | undefined; onDraft: () => void }
}) {
  const { status, saving, failed, changed } = marks.stateOf(row)
  const open = status === "open"
  const waited =
    row.source.occurredAt === undefined
      ? null
      : waitedText(row.source.occurredAt, now)
  const who = row.party ?? "Unknown"
  const draftFailed =
    drafting?.state?.status === "failed" ? drafting.state.reason : undefined
  return (
    <LinkRow data-owed-row={drafting === undefined ? undefined : row.id}>
      <ThingRow
        mark={
          <span className="flex w-3.5 shrink-0 justify-center">
            <Dot
              mark={!open ? "so" : drafting === undefined ? "past" : "waits"}
            />
          </span>
        }
        title={
          <RowLink
            href={thingHref(
              "document",
              documentParams(row.source.documentId, row.source.span)
            )}
          >
            {who}
          </RowLink>
        }
        detail={
          <>
            {getReplySubject(row)}
            {open ? (
              waited === null ? null : (
                `, ${waited}`
              )
            ) : (
              <>
                {", "}
                <span role={changed ? "status" : undefined}>done</span>
              </>
            )}
          </>
        }
      >
        <RowActions>
          {open && drafting !== undefined ? (
            <DraftButton
              row={row}
              state={drafting.state}
              offline={offline}
              onDraft={drafting.onDraft}
            />
          ) : null}
          <Button
            variant="ghost"
            className="min-h-11"
            disabled={offline || saving}
            aria-busy={saving}
            aria-label={`${open ? "Done" : "Undo"}: ${who}`}
            title={offline ? "Unavailable offline" : undefined}
            onClick={() => (open ? marks.finish(row) : marks.reopen(row))}
          >
            {open ? "Done" : "Undo"}
          </Button>
        </RowActions>
      </ThingRow>
      {failed === undefined ? null : (
        <p role="alert" className="pb-2 pl-6.5 text-sm text-destructive">
          {resolveFailureMessage(failed)}
        </p>
      )}
      {draftFailed === undefined ? null : (
        <p
          role="alert"
          className="relative z-1 pb-2 pl-6.5 text-sm text-destructive"
        >
          {draftFailureMessage(draftFailed)}
          {draftFailed === "connector_paused" ? (
            <>
              {" "}
              <Link
                href={thingHref("connections")}
                className="font-medium underline underline-offset-4"
              >
                Open Connections
              </Link>
            </>
          ) : null}
        </p>
      )}
    </LinkRow>
  )
}

export interface RepliesViewProps {
  initialEntity?: string
  size?: ThingSize
  now?: Date
}

/** Who waits for the owner, and full size also whom the owner waits for. */
export function RepliesView({
  initialEntity = "all",
  size = "full",
  now = new Date(),
}: RepliesViewProps) {
  const full = size === "full"
  const [entity, setEntity] = React.useState(initialEntity)
  const businesses = useBusinesses()
  const offline = useReachability() !== "reachable"
  const notice = getPartialCoverageNotice(useMailConnectors())
  const { state, retry } = usePages<ObligationItem, readonly ObligationItem[]>(
    entity,
    async (_offset, signal) => {
      // Asked per direction, so other obligations never fill the page.
      const load = (direction: "owed" | "waiting") =>
        loadLedgerObligations(signal, {
          entity,
          status: "open",
          direction,
          order: "newest",
          limit: MOST_ROWS,
        })
      const [owed, waiting] = await Promise.all([load("owed"), load("waiting")])
      if (owed.status !== "ok") return owed
      if (waiting.status !== "ok") return waiting
      return {
        status: "ok",
        page: {
          rows: sortReplies(owed.data.obligations),
          nextOffset: null,
          extra: sortReplies(waiting.data.obligations),
        },
      }
    }
  )
  const marks = useObligationMarks("resolve")
  const { drafts, draft } = useDrafts()

  const ready = state.status === "ready" ? state.page : null
  const owed = ready === null ? [] : ready.rows
  const waiting = ready === null ? [] : ready.extra
  const shown = full ? owed : owed.slice(0, CARD_ROWS)
  const hidden = owed.length - shown.length
  useThingTitle(
    ready !== null && owed.length === 0 ? "You owe no replies" : null
  )

  const root = React.useRef<HTMLDivElement>(null)
  const keys = useCardKeys(root, "j k d", (event) => {
    const focused = document.activeElement
      ?.closest("[data-owed-row]")
      ?.getAttribute("data-owed-row")
    const current = shown.find((row) => String(row.id) === focused)
    if (event.key === "j" || event.key === "k") {
      const next = moveRowFocus(
        shown.map((row) => row.id),
        current?.id ?? null,
        event.key === "j" ? "next" : "previous"
      )
      if (next === null) return
      event.preventDefault()
      // The row's link takes the focus, so Enter opens the thread by itself.
      root.current
        ?.querySelector<HTMLElement>(`[data-owed-row="${String(next)}"] a`)
        ?.focus()
    } else if (event.key === "d" && !event.repeat && current !== undefined) {
      event.preventDefault()
      if (!offline && marks.stateOf(current).status === "open") draft(current)
    }
  })

  const rowsOf = (rows: readonly ObligationItem[], owedRows: boolean) =>
    rows.map((row) => (
      <ReplyRow
        key={row.id}
        row={row}
        now={now}
        marks={marks}
        offline={offline}
        {...(owedRows
          ? {
              drafting: {
                state: drafts.get(row.id),
                onDraft: () => draft(row),
              },
            }
          : {})}
      />
    ))

  return (
    <div ref={root} {...keys} className="@container flex flex-col gap-3">
      {full ? (
        <BusinessFilter
          businesses={businesses}
          value={entity}
          onChange={setEntity}
        />
      ) : null}
      {state.status === "loading" ? (
        <LoadingRows label="Loading replies…" rows={full ? 6 : 3} />
      ) : state.status !== "ready" ? (
        <LoadFailed message="Couldn't load your replies." onRetry={retry} />
      ) : (
        <>
          {notice === null ? null : <ListNote>{notice}</ListNote>}
          {owed.length === 0 ? (
            <ListNote>Nobody is waiting to hear from you.</ListNote>
          ) : (
            <ThingRows aria-label="Waiting for you">
              {rowsOf(shown, true)}
            </ThingRows>
          )}
          {full ? (
            <section aria-labelledby="replies-waiting">
              <h3 id="replies-waiting" className="pt-3 font-medium">
                You are waiting for
              </h3>
              {waiting.length === 0 ? (
                <ListNote>Nobody owes you a reply.</ListNote>
              ) : (
                <ThingRows aria-labelledby="replies-waiting">
                  {rowsOf(waiting, false)}
                </ThingRows>
              )}
            </section>
          ) : hidden > 0 || waiting.length > 0 ? (
            <CardFoot>
              <OpenButton
                kind="replies"
                params={entity === "all" ? {} : { entity }}
              >
                {[
                  ...(hidden > 0 ? [`${String(hidden)} more`] : []),
                  ...(waiting.length > 0
                    ? [`${String(waiting.length)} owed to you`]
                    : []),
                ].join(", ")}
              </OpenButton>
            </CardFoot>
          ) : null}
        </>
      )}
    </div>
  )
}
