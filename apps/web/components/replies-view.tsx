"use client"

import * as React from "react"
import Link from "next/link"
import type { CoreApiTextsWaiting } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { ReadProblem } from "@/components/day-section"
import {
  BusinessFilter,
  CardFoot,
  ListNote,
  LoadingRows,
  OpenButton,
} from "@/components/list-parts"
import { useReachability } from "@/components/reachability"
import {
  ChoiceBar,
  ChoiceRow,
  ClearButton,
  ClearedBar,
  ClearTip,
} from "@/components/replies/clear-parts"
import { Detail, type Item } from "@/components/replies/detail"
import {
  answerableOf,
  askingLines,
  isSent,
  ofText,
  personOf,
  quietGroups,
  type Line,
  type Rest,
} from "@/components/replies/lines"
import { MailSearch, type Known } from "@/components/replies/mail-search"
import { Note } from "@/components/replies/parts"
import type { Signing } from "@/components/replies/reply-box"
import {
  Divider,
  Gist,
  Group,
  OpenPane,
  ReplyRow,
} from "@/components/replies/row"
import type { Said } from "@/components/replies/sender-actions"
import { useClearing } from "@/components/replies/use-clearing"
import { OPEN, useClosing } from "@/components/replies/use-closing"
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
import { loadLedgerObligations } from "@/lib/ledger"
import {
  isFiltered,
  loadMail,
  loadWaitingTexts,
  NO_FILTERS,
  type MailFilters,
} from "@/lib/replies/core"
import { closingFailure, pausedMail } from "@/lib/replies/owing"
import { isAnswered, markOf, phaseWord } from "@/lib/replies/phase"
import { joinTexts } from "@/lib/replies/texts"
import { waiterOf, waitingTitle, type Waiter } from "@/lib/replies/waiter"
import { thingHref } from "@/lib/things"

const CARD_ROWS = 5
/** The texts that ask nothing, which a card has under those. */
const CARD_QUIET_ROWS = 3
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

/** The first `most` lines, or the open one and as many as fit after it. */
function cut(
  lines: readonly Line[],
  open: Line | undefined,
  most: number | undefined
): readonly Line[] {
  const top = lines.slice(0, most)
  return open === undefined || top.includes(open) || !lines.includes(open)
    ? top
    : [open, ...top.slice(0, -1)]
}

/** What was read of the waiting texts. */
interface TextsRead {
  /** What core gave last: the same object while a later read of it fails. */
  given: CoreApiTextsWaiting | null
  failed: boolean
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
  /** The texts read last, for a later read of them that fails. */
  const lastTexts = React.useRef<CoreApiTextsWaiting | null>(null)
  /** The conversations chosen to clear; null while the owner is not choosing. */
  const [chosen, setChosen] = React.useState<ReadonlySet<string> | null>(null)
  const { state, reload, retry } = usePages<Waiter, Rest & TextsRead>(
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
      const [mail, owed, owing, texts] = await Promise.all([
        loadMail(filters, signal),
        ledger("owed"),
        ledger("waiting"),
        loadWaitingTexts(signal),
      ])
      if (!mail.ok)
        return {
          status:
            mail.reason === "unauthenticated" ? "unauthenticated" : "error",
        }
      if (!texts.ok && texts.reason === "unauthenticated")
        return { status: "unauthenticated" }
      if (owed.status !== "ok") return owed
      if (owing.status !== "ok") return owing
      const list = mail.value
      setKnown(list)
      const byId = new Map(owed.data.obligations.map((row) => [row.id, row]))
      // Whoever may not sort texts is shown none, and that is no failure.
      const none =
        !texts.ok &&
        (texts.reason === "forbidden" || texts.reason === "not_found")
      if (!signal.aborted && (texts.ok || none))
        lastTexts.current = texts.ok ? texts.value : null
      const given = lastTexts.current
      const { waiters, ...joined } = joinTexts(
        list.needsReply
          .filter(
            ({ obligationIds }) =>
              !business || obligationIds.some((id) => byId.has(id))
          )
          .map((reply) => waiterOf(reply, byId)),
        list.people,
        given?.conversations ?? [],
        // They cannot be searched, and core does not say which business one is for.
        { loose: !business && !isFiltered({ ...filters, texts: false }) }
      )
      return {
        status: "ok",
        page: {
          rows: waiters,
          nextOffset: null,
          extra: {
            list,
            owed: owed.data.obligations,
            owing: owing.data.obligations,
            texts: joined,
            given,
            failed: !texts.ok && given === null && !none,
          },
        },
      }
    }
  )
  const page = state.status === "ready" ? state.page : null
  const waiters = page?.rows ?? []
  const { asking = [], quiet: unasked = [] } = page?.extra.texts ?? {}
  const changed = useWorkChanged(reload)
  const replies = useReplies([...waiters, ...asking, ...unasked], changed)
  const closing = useClosing(changed)
  const clearing = useClearing(page?.extra.given ?? null, changed)

  const isListed = ({ text }: Line) =>
    text === undefined || !clearing.isCleared(text.chat)
  /** One that is answered or done stays in the list until it is read again, and waits no more. */
  const stillWaits = (line: Line) => {
    const to = answerableOf(line)
    return (
      to === undefined ||
      (!isAnswered(replies.phaseOf(to)) &&
        closing.stateOf({ source: to }).status !== "done")
    )
  }
  const lines = askingLines(waiters, asking, now).filter(isListed)
  /** The texts that ask nothing. */
  const quiet = unasked.map((loose) => ofText(loose, now)).filter(isListed)
  const waiting = lines.filter(stillWaits)
  const quietWaiting = quiet.filter(stillWaits)
  useThingTitle(
    page === null || filtered ? null : waitingTitle(waiting.map(personOf))
  )

  const groups =
    page === null || !full
      ? []
      : quietGroups(page.extra, { filtered, business }, now)
  const all = [...lines, ...quiet, ...groups.flatMap((group) => group.lines)]
  const lineOfDoc = (doc: string) =>
    [...lines, ...quiet].find(({ docs }) => docs?.includes(doc))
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
  const open =
    opens ??
    (full && loose === undefined ? (waiting[0] ?? quietWaiting[0]) : undefined)
  const stillFirst = useStillFirst(
    page === null ? undefined : (open?.key ?? null)
  )

  const inThisSize = (line: Line) => full || !isSent(line)
  const listed = lines.filter(inThisSize)
  const listedQuiet = quiet.filter(inThisSize)
  const shown = cut(listed, open, full ? undefined : CARD_ROWS)
  const shownQuiet = cut(listedQuiet, open, full ? undefined : CARD_QUIET_ROWS)
  const hidden =
    listed.length + listedQuiet.length - shown.length - shownQuiet.length
  const owing = page?.extra.owing.length ?? 0
  /** What the card's button to the whole list says; null when there is no more to see there. */
  const openWords =
    [
      ...(hidden > 0 ? [`${String(hidden)} more`] : []),
      ...(owing > 0 ? [`${String(owing)} owed to you`] : []),
    ].join(", ") ||
    (listed.length + listedQuiet.length === 0 ? "All conversations" : null)

  /** What Clear can take: every text that waits. */
  const texts = [...waiting, ...quietWaiting].flatMap(({ text, ...line }) =>
    text === undefined
      ? []
      : [{ ...line, chat: text.chat, seen: text.seen, who: line.title }]
  )
  const chosenTexts = texts.filter(({ chat }) => chosen?.has(chat) === true)
  const choosing = chosen !== null && texts.length > 0

  const root = React.useRef<HTMLDivElement>(null)
  const rowButtons = () => [
    ...(root.current?.querySelectorAll<HTMLElement>("[data-reply-row]") ?? []),
  ]
  const focusRow = (key: string) =>
    rowButtons()
      .find((button) => button.dataset["replyRow"] === key)
      ?.focus()
  const finish = ({ key, closable, text, title }: Line) => {
    if (text !== undefined) {
      // The row goes, so the keyboard goes on from the one next to it.
      const buttons = rowButtons()
      const at = buttons.findIndex(
        (button) => button.dataset["replyRow"] === key
      )
      ;(buttons[at + 1] ?? buttons[at - 1])?.focus()
      if (open?.key === key) setOpened(null)
      return clearing.clear([{ ...text, who: title }])
    }
    if (closable === undefined) return
    // The row stays, says so and has Undo; what it had open is over.
    if (open?.key === key) {
      setOpened(null)
      focusRow(key)
    }
    closing.finish(closable)
  }

  const choose = (next: ReadonlySet<string> | null) => {
    setSaid(null)
    setChosen(next)
  }
  // The button that began or ended the choosing is gone, so the keyboard goes on from the list.
  const focusList = React.useEffectEvent(() => {
    if (document.activeElement !== document.body) return
    root.current
      ?.querySelector<HTMLElement>("[data-text-choice], [data-reply-row]")
      ?.focus({ preventScroll: true })
  })
  const began = React.useRef(choosing)
  React.useEffect(() => {
    if (began.current !== choosing) focusList()
    began.current = choosing
  }, [choosing])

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
    } else if (event.key === "Escape" && choosing) {
      event.preventDefault()
      choose(null)
    } else if (event.key === "Escape") {
      // Full size always shows one, and there Escape is the way back to the chat.
      if (full || open === undefined) return
      event.preventDefault()
      setOpened(null)
      focusRow(open.key)
    } else if (event.key === "m" && !event.repeat) {
      const line = all.find((candidate) => candidate.key === key)
      if (line?.closable === undefined && line?.text === undefined) return
      event.preventDefault()
      if (key !== inHand.key || !(inHand.wentTo || mayFinish)) return
      if (signing.offline) return
      if (
        line.closable === undefined ||
        closing.stateOf(line.closable).status === "open"
      )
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
          line === undefined ||
          (line.closable === undefined
            ? line.text === undefined
            : closing.stateOf(line.closable).status === "done")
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

  const detail = (of: Line["detail"]) =>
    typeof of === "string" ? (
      <bdi className="line-clamp-1 [overflow-wrap:anywhere]">{of}</bdi>
    ) : (
      <Gist {...of} />
    )

  const rowOf = (line: Line) => {
    const { item, closable } = line
    const to = answerableOf(line)
    const phase = to && replies.phaseOf(to)
    const word = phase && phaseWord(phase)
    /** It asks nothing, so it has no mark of a reply that is owed until one is on its way. */
    const isQuiet = item.group === "text" && !item.loose.text.asks
    const state = closable === undefined ? OPEN : closing.stateOf(closable)
    const isOpen = open?.key === line.key
    return (
      <ReplyRow
        key={line.key}
        itemKey={line.key}
        title={line.title}
        detail={detail(line.detail)}
        unread={line.unread === true}
        aside={word ?? line.aside}
        {...(line.channel === undefined ? {} : { channel: line.channel })}
        {...(phase === undefined || (isQuiet && phase.step === "write")
          ? {}
          : { mark: markOf(phase) })}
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
        action={
          isQuiet && !word ? (
            <ClearButton
              who={line.title}
              offline={signing.offline}
              onClear={() => finish(line)}
            />
          ) : null
        }
      >
        {isOpen ? detailOf(item, line) : null}
      </ReplyRow>
    )
  }

  const choiceOf = (line: Line & { chat: string }) => (
    <ChoiceRow
      key={line.key}
      chat={line.chat}
      title={line.title}
      detail={detail(line.detail)}
      aside={line.aside}
      checked={chosen?.has(line.chat) === true}
      onToggle={(on) =>
        setChosen((current) => {
          const next = new Set(current)
          if (on) next.add(line.chat)
          else next.delete(line.chat)
          return next
        })
      }
    />
  )

  const selectButton =
    texts.length < 2 ? null : (
      <Button
        variant="ghost"
        className="min-h-11 px-3 text-muted-foreground"
        onClick={() => choose(new Set())}
      >
        Select texts
      </Button>
    )

  const total = page?.extra.given?.total ?? 0
  const given = page?.extra.given?.conversations.length ?? 0
  const quietId = React.useId()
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
      {full && !choosing ? (
        <>
          <MailSearch known={known} filters={filters} onChange={setFilters} />
          <BusinessFilter
            businesses={businesses}
            value={entity}
            onChange={setEntity}
          />
          {selectButton === null ? null : (
            <div className="-mx-3 flex">{selectButton}</div>
          )}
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
      ) : choosing ? (
        <>
          <ul aria-label="Texts to choose from" className="flex flex-col">
            {texts.map(choiceOf)}
          </ul>
          <ChoiceBar
            full={full}
            chosen={chosenTexts.length}
            all={texts.length}
            offline={signing.offline}
            onClear={() => {
              clearing.clear(chosenTexts)
              setOpened(null)
              choose(null)
            }}
            onAll={() => setChosen(new Set(texts.map(({ chat }) => chat)))}
            onCancel={() => choose(null)}
          />
        </>
      ) : (
        <>
          {paused === null ? null : <ListNote>{paused}</ListNote>}
          {page.extra.failed ? (
            <ReadProblem
              text="Couldn't load the texts that wait."
              onRetry={reload}
            />
          ) : null}
          {loose === undefined ? null : (
            <OpenPane label="Conversation">
              {detailOf({ group: "doc", doc: loose })}
            </OpenPane>
          )}
          {listed.length > 0 || listedQuiet.length > 0 ? null : filtered ? (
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
            {shownQuiet.length === 0 ? null : (
              <>
                <Divider id={quietId} aside={<ClearTip />}>
                  Texts that ask nothing
                </Divider>
                <ul aria-labelledby={quietId} className="contents">
                  {shownQuiet.map(rowOf)}
                </ul>
              </>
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
          {full && total > given ? (
            <ListNote>
              {String(given)} of {String(total)} text conversations are listed.
            </ListNote>
          ) : null}
          {full && page.extra.list.truncated ? (
            <ListNote>
              Only the newest messages are listed. Search for older ones.
            </ListNote>
          ) : null}
          {!full && (openWords !== null || selectButton !== null) ? (
            <CardFoot>
              {openWords === null ? null : (
                <OpenButton kind="replies" params={business ? { entity } : {}}>
                  {openWords}
                </OpenButton>
              )}
              {selectButton}
            </CardFoot>
          ) : null}
          {clearing.notice === null ? null : (
            <ClearedBar
              full={full}
              notice={clearing.notice}
              offline={signing.offline}
              onUndo={clearing.undo}
            />
          )}
        </>
      )}
    </div>
  )
}
