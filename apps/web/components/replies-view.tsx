"use client"

import * as React from "react"
import Link from "next/link"
import type {
  CoreApiMailList,
  CoreApiMailRow,
  CoreApiMailSender,
} from "@eido/schemas"
import { ReadProblem } from "@/components/day-section"
import {
  BusinessFilter,
  CardFoot,
  ListNote,
  LoadingRows,
  OpenButton,
} from "@/components/list-parts"
import { useReachability } from "@/components/reachability"
import { Detail, type Item } from "@/components/replies/detail"
import { MailSearch, type Known } from "@/components/replies/mail-search"
import { Note } from "@/components/replies/parts"
import type { Signing } from "@/components/replies/reply-box"
import { Group, OpenPane, ReplyRow } from "@/components/replies/row"
import type { Said } from "@/components/replies/sender-actions"
import {
  OPEN,
  useClosing,
  type Closable,
} from "@/components/replies/use-closing"
import { useReplies } from "@/components/replies/use-replies"
import { useThingTitle, type ThingSize } from "@/components/things/context"
import { useBusinesses } from "@/hooks/use-businesses"
import { useCardKeys } from "@/hooks/use-card-keys"
import { usePages } from "@/hooks/use-pages"
import { usePasskeyEnrolled } from "@/hooks/use-passkey-enrolled"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSecondPressOver, useStillFirst } from "@/hooks/use-second-press"
import { useWorkChanged } from "@/hooks/use-work-changed"
import { loadConnectors, type Connector } from "@/lib/connectors"
import { loadLedgerObligations, type ObligationItem } from "@/lib/ledger"
import {
  isFiltered,
  loadMail,
  NO_FILTERS,
  type MailFilters,
} from "@/lib/replies/core"
import { closingFailure, owingSubject, pausedMail } from "@/lib/replies/owing"
import { isAnswered, markOf, phaseNow, phaseWord } from "@/lib/replies/phase"
import { oneLine } from "@/lib/replies/plain"
import {
  answerBy,
  count,
  dayText,
  longestFirst,
  partyName,
  waitedText,
  waiterOf,
  waitingTitle,
  type Channel,
  type Waiter,
} from "@/lib/replies/waiter"
import { thingHref } from "@/lib/things"

const CARD_ROWS = 5
/** The most core sends at once. */
const MOST_ROWS = 200

/** Accounts that are paused, for the line that says whose mail is missing. */
function usePausedMail(): string | null {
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
  return pausedMail(connectors)
}

/** What comes with the replies: the rest of the mail, and the ledger's side of it. */
interface Rest {
  list: CoreApiMailList
  owed: readonly ObligationItem[]
  owing: readonly ObligationItem[]
}

/** One line of the list, and what it opens. */
interface Line {
  key: string
  item: Item
  title: string
  detail: string
  unread?: boolean
  aside: string | null
  channel?: Channel
  /** What Done closes, for what is the owner's to close. */
  closable?: Closable
}

const ofWaiter = (waiter: Waiter, now: Date): Line => ({
  key: `reply ${waiter.id}`,
  item: { group: "waiter", waiter },
  title: waiter.who,
  // The row is one line, so what comes last is what is cut.
  detail: [
    ...(waiter.deadline === null ? [] : [answerBy(waiter.deadline, now)]),
    waiter.about,
  ].join(", "),
  unread: waiter.unread === true,
  aside: waitedText(waiter.since, now),
  channel: waiter.channel,
  closable: {
    source: waiter,
    obligationIds: waiter.obligationIds,
    finish: "resolve",
  },
})

const ofOwing = (row: ObligationItem, now: Date): Line => ({
  key: `owing ${String(row.id)}`,
  item: { group: "doc", doc: row.source.documentId },
  title: oneLine(row.party, "Unknown"),
  detail: owingSubject(row),
  aside: waitedText(row.source.occurredAt ?? null, now),
  closable: { source: row, obligationIds: [row.id], finish: "resolve" },
})

const ofPerson = (row: CoreApiMailRow, now: Date): Line => ({
  key: `mail ${row.documentId}`,
  item: { group: "person", row },
  title: partyName(row.sender),
  detail: oneLine(row.subject, "No subject"),
  unread: row.unread === true,
  aside: waitedText(row.date, now),
  channel: row.kind,
})

const ofDate = (
  date: CoreApiMailList["deadlines"][number],
  now: Date
): Line => ({
  key: `date ${String(date.obligationId)}`,
  item: { group: "date", row: date.row },
  title: oneLine(date.action, "Something is due"),
  detail: partyName(date.row.sender),
  aside: dayText(date.dueAt, now),
  closable: {
    source: date,
    obligationIds: [date.obligationId],
    finish: "done",
  },
})

const ofSender = (sender: CoreApiMailSender, notImportant: boolean): Line => ({
  key: `from ${String(sender.own)} ${sender.address}`,
  item: { group: "sender", sender, notImportant },
  title:
    sender.address === "unknown" && sender.name === null
      ? "Unknown sender"
      : partyName(sender),
  detail: [
    oneLine(sender.newest.subject, "No subject"),
    // Null is not known, which says nothing either way.
    ...(sender.unread !== null && sender.unread > 0
      ? [`${String(sender.unread)} unread`]
      : []),
  ].join(", "),
  aside: count(sender.messages, "message"),
  channel: sender.kind,
})

interface QuietGroup {
  name: string
  title: string
  lines: readonly Line[]
}

/** The rest of the list, each group behind its heading. */
function quietGroups(
  { list, owing }: Rest,
  { filtered, business }: { filtered: boolean; business: boolean },
  now: Date
): QuietGroup[] {
  const { people, deadlines, others, notImportant, totals } = list
  return [
    {
      name: "owing",
      title: `You wait for ${count(owing.length, "reply", "replies")}`,
      // The ledger has no search, so with one these would not be what was asked for.
      lines: filtered ? [] : owing.map((row) => ofOwing(row, now)),
    },
    // Core does not say which business the rest of the mail is for.
    ...(business
      ? []
      : [
          {
            name: "people",
            title: `${count(people.length, "other conversation")} with people`,
            lines: people.map((row) => ofPerson(row, now)),
          },
          {
            name: "dates",
            title: `${count(deadlines.length, "date")} in your mail`,
            lines: deadlines.map((date) => ofDate(date, now)),
          },
          {
            name: "others",
            title: `${count(totals.messages, "other message")} from ${count(totals.senders, "sender")}`,
            lines: others.map((sender) => ofSender(sender, false)),
          },
          {
            name: "notImportant",
            title: `${count(notImportant.length, "sender")} not important`,
            lines: notImportant.map((sender) => ofSender(sender, true)),
          },
        ]),
  ].filter(({ lines }) => lines.length > 0)
}

/** What the owner opened: a line, or a message an address names. Null is nothing on purpose. */
type Opened = { key: string } | { doc: string } | null

export interface RepliesViewProps {
  initialEntity?: string | undefined
  /** A message of the conversation to open. */
  initialDoc?: string | undefined
  size?: ThingSize
  now?: Date
}

/**
 * Who waits for the owner's answer, by mail and by text, each with its reply. Full size has the
 * rest of the mail too, behind headings.
 */
export function RepliesView({
  initialEntity = "all",
  initialDoc,
  size = "full",
  now = new Date(),
}: RepliesViewProps) {
  const full = size === "full"
  const [entity, setEntity] = React.useState(initialEntity)
  const [filters, setFilters] = React.useState<MailFilters>(NO_FILTERS)
  const [known, setKnown] = React.useState<Known | null>(null)
  const [opened, setOpened] = React.useState<Opened>(
    initialDoc === undefined ? null : { doc: initialDoc }
  )
  const [turned, setTurned] = React.useState<ReadonlySet<string>>(new Set())
  const [said, setSaid] = React.useState<Said | null>(null)
  const businesses = useBusinesses()
  const paused = usePausedMail()
  const signing: Signing = {
    offline: useReachability() !== "reachable",
    enrolled: usePasskeyEnrolled(),
  }
  const filtered = isFiltered(filters)
  const business = entity !== "all"
  const { state, reload, retry } = usePages<Waiter, Rest>(
    JSON.stringify([entity, filters]),
    async (_offset, signal) => {
      // Asked per direction, so other obligations never fill the page.
      const ledger = (direction: "owed" | "waiting") =>
        loadLedgerObligations(signal, {
          entity,
          status: "open",
          direction,
          order: "newest",
          limit: MOST_ROWS,
        })
      const [mail, owed, owing] = await Promise.all([
        loadMail(filters, signal),
        ledger("owed"),
        ledger("waiting"),
      ])
      if (!mail.ok)
        return {
          status:
            mail.reason === "unauthenticated" ? "unauthenticated" : "error",
        }
      if (owed.status !== "ok") return owed
      if (owing.status !== "ok") return owing
      const list = mail.value
      setKnown(list)
      const byId = new Map(owed.data.obligations.map((row) => [row.id, row]))
      const waiters = longestFirst(
        list.needsReply
          .filter(
            ({ obligationIds }) =>
              !business || obligationIds.some((id) => byId.has(id))
          )
          .map((reply) => waiterOf(reply, byId))
      )
      const answered = (waiter: Waiter) =>
        isAnswered(phaseNow(undefined, waiter.live))
      return {
        status: "ok",
        page: {
          // One that is answered stays listed until its mail is read back, after those who wait.
          rows: [
            ...waiters.filter((waiter) => !answered(waiter)),
            ...waiters.filter(answered),
          ],
          nextOffset: null,
          extra: {
            list,
            owed: owed.data.obligations,
            owing: owing.data.obligations,
          },
        },
      }
    }
  )
  const page = state.status === "ready" ? state.page : null
  const waiters = page?.rows ?? []
  const changed = useWorkChanged(reload)
  const replies = useReplies(waiters, changed)
  const closing = useClosing(changed)

  const waits = (waiter: Waiter) =>
    !isAnswered(replies.phaseOf(waiter)) &&
    closing.stateOf({ source: waiter }).status !== "done"
  const waiting = waiters.filter(waits)
  useThingTitle(page === null || filtered ? null : waitingTitle(waiting))

  const lines = waiters.map((waiter) => ofWaiter(waiter, now))
  const groups =
    page === null || !full
      ? []
      : quietGroups(page.extra, { filtered, business }, now)
  const all = [...lines, ...groups.flatMap((group) => group.lines)]
  const lineOfDoc = (doc: string) =>
    lines.find(
      ({ item }) => item.group === "waiter" && item.waiter.docs.includes(doc)
    )
  const opens =
    opened === null
      ? undefined
      : "key" in opened
        ? all.find(({ key }) => key === opened.key)
        : lineOfDoc(opened.doc)
  /** A conversation the address names and no reply is owed in: it stands above the list. */
  const loose =
    opened !== null && "doc" in opened && opens === undefined
      ? opened.doc
      : undefined
  const firstWaiting = lines.find(
    ({ item }) => item.group === "waiter" && waits(item.waiter)
  )
  const open = opens ?? (full && loose === undefined ? firstWaiting : undefined)
  const stillFirst = useStillFirst(
    page === null ? undefined : (open?.key ?? null)
  )

  const listed = full
    ? lines
    : lines.filter(
        ({ item }) =>
          item.group === "waiter" &&
          !isAnswered(phaseNow(undefined, item.waiter.live))
      )
  const top = listed.slice(0, full ? undefined : CARD_ROWS)
  const shown =
    open === undefined || top.includes(open) || !lines.includes(open)
      ? top
      : [open, ...top.slice(0, CARD_ROWS - 1)]
  const hidden = listed.filter((line) => !shown.includes(line)).length

  const root = React.useRef<HTMLDivElement>(null)
  const rowButtons = () => [
    ...(root.current?.querySelectorAll<HTMLElement>("[data-reply-row]") ?? []),
  ]
  const focusRow = (key: string) =>
    rowButtons()
      .find((button) => button.dataset["replyRow"] === key)
      ?.focus()
  const finish = ({ key, closable }: Line) => {
    if (closable === undefined) return
    // The row stays, says so and has Undo; what it had open is over.
    if (open?.key === key) {
      setOpened(null)
      focusRow(key)
    }
    closing.finish(closable)
  }

  /** The row in hand. One that closed gives the keyboard to the one after it, by itself. */
  const [inHand, setInHand] = React.useState<{
    key: string | undefined
    wentTo: boolean
  }>({ key: undefined, wentTo: false })
  const mayFinish = useSecondPressOver(inHand.key ?? null, !inHand.wentTo)
  const keyOf = (element: Element | null) =>
    element?.closest<HTMLElement>("[data-reply-item]")?.dataset["replyItem"]
  const keys = useCardKeys(root, "j k Escape m", (event) => {
    const buttons = rowButtons()
    const key = keyOf(document.activeElement)
    if (event.key === "j" || event.key === "k") {
      if (buttons.length === 0) return
      event.preventDefault()
      const at = buttons.findIndex(
        (button) => button.dataset["replyRow"] === key
      )
      const to = at === -1 ? 0 : event.key === "j" ? at + 1 : at - 1
      const row = buttons[Math.min(Math.max(to, 0), buttons.length - 1)]
      row?.focus()
      // The owner went to this one, so it can be done at once.
      setInHand({ key: row?.dataset["replyRow"], wentTo: true })
    } else if (event.key === "Escape") {
      // Full size always shows one, and there Escape is the way back to the chat.
      if (full || open === undefined) return
      event.preventDefault()
      setOpened(null)
      focusRow(open.key)
    } else if (event.key === "m" && !event.repeat) {
      const line = all.find((candidate) => candidate.key === key)
      if (line?.closable === undefined) return
      event.preventDefault()
      if (key !== inHand.key || !(inHand.wentTo || mayFinish)) return
      if (!signing.offline && closing.stateOf(line.closable).status === "open")
        finish(line)
    }
  })

  const detailOf = (item: Item, line?: Line) =>
    page === null ? null : (
      <Detail
        key={line?.key ?? "loose"}
        item={item}
        list={page.extra.list}
        owed={page.extra.owed}
        replies={replies}
        signing={signing}
        full={full}
        now={now}
        cameUp={opened === null && !stillFirst}
        saving={
          line?.closable !== undefined &&
          closing.stateOf(line.closable).status === "saving"
        }
        onDone={
          line?.closable === undefined ||
          closing.stateOf(line.closable).status === "done"
            ? undefined
            : () => finish(line)
        }
        onRead={
          line !== undefined
            ? undefined
            : (docs) => {
                const [found] = docs.flatMap((doc) => lineOfDoc(doc) ?? [])
                if (found !== undefined) setOpened({ key: found.key })
              }
        }
        onChanged={changed}
        onStale={reload}
        onSaid={(next) => {
          setSaid(next)
          reload()
        }}
      />
    )

  const rowOf = (line: Line) => {
    const { item, closable } = line
    const phase =
      item.group === "waiter" ? replies.phaseOf(item.waiter) : undefined
    const state = closable === undefined ? OPEN : closing.stateOf(closable)
    const isOpen = open?.key === line.key
    return (
      <ReplyRow
        key={line.key}
        itemKey={line.key}
        title={line.title}
        detail={line.detail}
        unread={line.unread === true}
        aside={(phase && phaseWord(phase)) ?? line.aside}
        {...(line.channel === undefined ? {} : { channel: line.channel })}
        {...(phase === undefined ? {} : { mark: markOf(phase) })}
        open={isOpen}
        staysOpen={full}
        closing={state}
        offline={signing.offline}
        failed={
          state.failed === undefined ? null : closingFailure(state.failed)
        }
        onToggle={() => {
          setSaid(null)
          setOpened(isOpen ? null : { key: line.key })
        }}
        onUndo={() => {
          if (closable !== undefined) closing.undo(closable)
        }}
      >
        {isOpen ? detailOf(item, line) : null}
      </ReplyRow>
    )
  }

  const owing = page?.extra.owing.length ?? 0
  return (
    <div
      ref={root}
      {...keys}
      className="@container flex flex-col gap-3"
      onFocus={({ target }) => {
        const key = keyOf(target)
        if (key !== inHand.key) setInHand({ key, wentTo: false })
      }}
      onKeyDown={(event) => {
        // Out of the text and back to its row, before Escape means anything else.
        if (event.key !== "Escape" || !(event.target instanceof HTMLElement))
          return
        if (event.target.tagName !== "TEXTAREA" || open === undefined) return
        event.preventDefault()
        event.stopPropagation()
        focusRow(open.key)
      }}
    >
      {full ? (
        <>
          <MailSearch known={known} filters={filters} onChange={setFilters} />
          <BusinessFilter
            businesses={businesses}
            value={entity}
            onChange={setEntity}
          />
        </>
      ) : null}
      {said === null ? null : (
        <div className="flex flex-wrap items-center gap-x-3">
          <Note alert={said.alert}>{said.text}</Note>
          {said.intentId === undefined ? null : (
            <Link
              href={thingHref("done", { intent: said.intentId })}
              className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
            >
              See it
            </Link>
          )}
        </div>
      )}
      {state.status === "loading" ? (
        <LoadingRows label="Loading replies…" rows={full ? 6 : 3} />
      ) : page === null ? (
        <ReadProblem text="Couldn't load your replies." onRetry={retry} />
      ) : (
        <>
          {paused === null ? null : <ListNote>{paused}</ListNote>}
          {loose === undefined ? null : (
            <OpenPane label="Conversation">
              {detailOf({ group: "doc", doc: loose })}
            </OpenPane>
          )}
          {listed.length > 0 ? null : filtered ? (
            <ListNote>No reply you owe matches.</ListNote>
          ) : (
            // The title says it.
            <p role="status" className="sr-only">
              {waitingTitle([])}
            </p>
          )}
          <div
            {...(full ? { "data-full": "" } : {})}
            className="flex flex-col @3xl:data-full:grid @3xl:data-full:grid-cols-[minmax(0,20rem)_minmax(0,1fr)] @3xl:data-full:gap-x-6"
          >
            {shown.length === 0 ? null : (
              <ul aria-label="Waiting for you" className="contents">
                {shown.map(rowOf)}
              </ul>
            )}
            {groups.map(({ name, title, lines: rows }) => {
              // A search opens every group; a press turns that one round either way.
              const turn = `${name} ${String(filtered)}`
              const isOpen = turned.has(turn) !== filtered
              return (
                <Group
                  key={name}
                  title={title}
                  open={isOpen}
                  onToggle={() =>
                    setTurned((current) => {
                      const next = new Set(current)
                      if (!next.delete(turn)) next.add(turn)
                      return next
                    })
                  }
                >
                  {rows.map(rowOf)}
                </Group>
              )
            })}
          </div>
          {full && page.extra.list.truncated ? (
            <ListNote>
              Only the newest messages are listed. Search for older ones.
            </ListNote>
          ) : null}
          {!full && (hidden > 0 || owing > 0 || listed.length === 0) ? (
            <CardFoot>
              <OpenButton kind="replies" params={business ? { entity } : {}}>
                {[
                  ...(hidden > 0 ? [`${String(hidden)} more`] : []),
                  ...(owing > 0 ? [`${String(owing)} owed to you`] : []),
                ].join(", ") || "All conversations"}
              </OpenButton>
            </CardFoot>
          ) : null}
        </>
      )}
    </div>
  )
}
