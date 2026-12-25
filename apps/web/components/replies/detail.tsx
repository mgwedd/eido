"use client"

import * as React from "react"
import type {
  CoreApiMailList,
  CoreApiMailRow,
  CoreApiMailSender,
  CoreApiMailThread,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { Conversation } from "@/components/replies/conversation"
import { ReplyBox, type Signing } from "@/components/replies/reply-box"
import { SenderActions, type Said } from "@/components/replies/sender-actions"
import {
  useConversation,
  type Read,
} from "@/components/replies/use-conversation"
import type { Replies } from "@/components/replies/use-replies"
import { useSecondPressOver } from "@/hooks/use-second-press"
import type { ObligationItem } from "@/lib/ledger"
import { oneLine } from "@/lib/replies/plain"
import {
  answerBy,
  count,
  partyName,
  sendsFrom,
  type Waiter,
} from "@/lib/replies/waiter"

/** Everything the list can open, by the group it is in. */
export type Item =
  | { group: "waiter"; waiter: Waiter }
  | { group: "person"; row: CoreApiMailRow }
  | { group: "date"; row: CoreApiMailRow }
  | { group: "sender"; sender: CoreApiMailSender; notImportant: boolean }
  /** Someone the owner waits for, or a conversation an address names and no group holds. */
  | { group: "doc"; doc: string }

const docOf = (item: Item): string => {
  switch (item.group) {
    case "waiter":
      return item.waiter.doc
    case "person":
    case "date":
      return item.row.documentId
    case "sender":
      return item.sender.newest.documentId
    case "doc":
      return item.doc
  }
}

/** Whose mail this is: what the sender's buttons act on. */
function senderOf(
  item: Item
): { address: string; name: string; notImportant: boolean } | null {
  const of = (
    party: { name: string | null; address: string | null },
    notImportant = false
  ) =>
    party.address === null
      ? null
      : { address: party.address, name: partyName(party), notImportant }
  switch (item.group) {
    case "waiter":
      return of({ name: item.waiter.who, address: item.waiter.address })
    case "person":
      return of(item.row.sender)
    case "sender":
      // Core's own word for mail that names no sender, which it can neither mark nor archive.
      return item.sender.own || item.sender.address === "unknown"
        ? null
        : of(item.sender, item.notImportant)
    default:
      return null
  }
}

const sameAddress = (a: string, b: string | null) =>
  a.trim().toLowerCase() === b?.trim().toLowerCase()

/** What it is about, and from there how much there is of it. */
function Heading({
  item,
  read,
  accounts,
  now,
}: {
  item: Item
  read: Read<CoreApiMailThread>
  accounts: CoreApiMailList["accounts"]
  now: Date
}) {
  const thread = read.status === "ready" ? read.value : null
  const account = thread?.account ?? null
  const facts = [
    ...(item.group === "waiter" && item.waiter.deadline !== null
      ? [answerBy(item.waiter.deadline, now)]
      : []),
    ...(thread === null ? [] : [count(thread.total, "message")]),
    // Which of the owner's mailboxes only matters when there is more than one.
    ...(account === null || accounts.length < 2
      ? []
      : [
          `to ${oneLine(accounts.find(({ id }) => id === account)?.label ?? account, account)}`,
        ]),
  ]
  const about =
    item.group === "waiter"
      ? item.waiter.about
      : item.group === "sender"
        ? oneLine(item.sender.newest.subject, "No subject")
        : item.group === "doc"
          ? oneLine(
              thread?.subject ?? null,
              thread?.kind === "text" ? "Texts" : "No subject"
            )
          : oneLine(item.row.subject, "No subject")
  return (
    <div>
      <h4
        className={cn(
          "font-semibold [overflow-wrap:anywhere]",
          // Its row right above says it too, unless the two stand side by side.
          item.group !== "doc" && "sr-only @3xl:not-sr-only"
        )}
      >
        <bdi>{about}</bdi>
      </h4>
      {facts.length === 0 ? null : (
        <p className="text-sm [overflow-wrap:anywhere] text-muted-foreground">
          {facts.join(", ")}
        </p>
      )}
    </div>
  )
}

/** One conversation, with the reply when one is owed. Give it a key of its own per item. */
export function Detail({
  item,
  list,
  owed,
  replies,
  signing,
  full,
  now,
  cameUp,
  saving,
  onDone,
  onRead,
  onChanged,
  onStale,
  onSaid,
}: {
  item: Item
  list: CoreApiMailList
  /** Every open owed reply in the ledger. */
  owed: readonly ObligationItem[]
  replies: Replies
  signing: Signing
  full: boolean
  now: Date
  /** It opened by itself, as the next one does once one is done. */
  cameUp: boolean
  /** Done is on its way to core. */
  saving: boolean
  /** Takes it off the owner's hands; absent for what is nobody's to do, or already done. */
  onDone?: (() => void) | undefined
  /** The messages an address led to, so the row they belong to can open. */
  onRead?: ((documentIds: readonly string[]) => void) | undefined
  /** What the gate holds may have changed. */
  onChanged: () => void
  /** The list is behind what the gate holds. */
  onStale: () => void
  onSaid: (said: Said) => void
}) {
  const [read, retry] = useConversation(docOf(item))
  const tell = React.useEffectEvent((thread: CoreApiMailThread) =>
    onRead?.(thread.messages.map(({ documentId }) => documentId))
  )
  React.useEffect(() => {
    if (read.status === "ready") tell(read.value)
  }, [read])

  // Nothing about it can be read while it loads. What the owner opened can be done without that.
  const pressable = useSecondPressOver(
    cameUp && read.status === "loading" ? null : "shown",
    cameUp
  )
  const sender = senderOf(item)
  const conversation = (
    <Conversation read={read} onRetry={retry} now={now} whole={full} />
  )
  const done =
    onDone === undefined ? null : (
      <Button
        variant="ghost"
        className="min-h-11 px-4"
        disabled={signing.offline || saving || !pressable}
        aria-busy={saving}
        title={signing.offline ? "Unavailable offline" : undefined}
        onClick={onDone}
      >
        Done
      </Button>
    )
  return (
    <>
      {full || item.group === "doc" ? (
        <Heading item={item} read={read} accounts={list.accounts} now={now} />
      ) : null}
      {item.group === "waiter" ? (
        <ReplyBox
          waiter={item.waiter}
          replies={replies}
          signing={signing}
          full={full}
          now={now}
          from={sendsFrom(item.waiter, list.accounts)}
          namesFrom={list.accounts.length > 1}
          cameUp={cameUp}
          done={done}
        >
          {conversation}
        </ReplyBox>
      ) : (
        <>
          {conversation}
          {done === null ? null : <div>{done}</div>}
        </>
      )}
      {full && sender !== null ? (
        <SenderActions
          {...sender}
          sender={[...list.others, ...list.notImportant].find(({ address }) =>
            sameAddress(address, sender.address)
          )}
          owes={
            item.group === "waiter" ||
            // The ledger's own list, since a filter can hide the conversation.
            owed.some(({ party }) => sameAddress(sender.address, party))
          }
          signing={signing}
          onChanged={onChanged}
          onStale={onStale}
          onSaid={onSaid}
        />
      ) : null}
    </>
  )
}
