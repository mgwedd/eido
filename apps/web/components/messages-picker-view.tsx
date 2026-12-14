"use client"

import { ArrowLeft, Check, Info, RefreshCw } from "lucide-react"
import Link from "next/link"
import * as React from "react"

import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@eido/ui/components/alert"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { Checkbox } from "@eido/ui/components/checkbox"
import { Skeleton } from "@eido/ui/components/skeleton"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@eido/ui/components/table"
import { useIsMobile } from "@eido/ui/hooks/use-mobile"
import { cn } from "@eido/ui/lib/utils"
import { AdminError } from "@/components/admin-shell"
import {
  ChangeChip,
  ConversationName,
  ServiceChip,
  typeLabel,
} from "@/components/messages-parts"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  useAuthenticatorLabel,
  type AuthenticatorLabel,
} from "@/lib/authenticator"
import {
  allowlistFrom,
  changeText,
  differs,
  formatLastActivity,
  handlesOf,
  listChange,
  loadConversations,
  MESSAGES_PICKER_URL,
  MESSAGES_REVIEW_URL,
  rowChange,
  signedGuids,
  type ConversationEntry,
} from "@/lib/messages-conversations"
import {
  clearMessagesDraft,
  readMessagesDraft,
  saveMessagesDraft,
} from "@/lib/messages-draft"

/** The most conversations one signed list holds (the gate's schema bound). */
export const MAX_ALLOWED_CONVERSATIONS = 200

type PickerState =
  | { status: "loading" }
  | { status: "empty" }
  | { status: "no-access" }
  | { status: "unreachable" }
  | {
      status: "ready"
      entries: readonly ConversationEntry[]
      selected: ReadonlySet<string>
      /** A change is waiting for its signature: the rows are locked until it is signed or cancelled. */
      pending: boolean
      /** The list was just signed. */
      saved: boolean
    }

const toUnlock = () =>
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )

/** Reads the conversations and the signed flags; the edited list is the one kept for review. */
function useMessagesPicker() {
  const [state, setState] = React.useState<PickerState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    const controller = new AbortController()
    void loadConversations(controller.signal).then((load) => {
      if (controller.signal.aborted) return
      if (load.status === "expired") return toUnlock()
      if (load.status !== "ready") return setState({ status: load.status })
      if (load.conversations.length === 0) return setState({ status: "empty" })
      const signed = signedGuids(load.conversations)
      const draft = readMessagesDraft()
      const guids = new Set(draft?.conversations)
      const edited = new Set(
        load.conversations
          .map((entry) => entry.conversation.guid)
          .filter((guid) => guids.has(guid))
      )
      const pending = draft !== undefined && differs(listChange(signed, edited))
      if (draft !== undefined && !pending) clearMessagesDraft()
      const saved =
        new URLSearchParams(window.location.search).get("saved") === "1"
      if (saved) window.history.replaceState(null, "", MESSAGES_PICKER_URL)
      setState({
        status: "ready",
        entries: load.conversations,
        selected: pending ? edited : signed,
        pending,
        saved,
      })
    })
    return () => controller.abort()
  }, [attempt])

  const toggle = React.useCallback((guid: string) => {
    setState((current) => {
      if (current.status !== "ready" || current.pending) return current
      const selected = new Set(current.selected)
      if (selected.has(guid)) selected.delete(guid)
      else if (selected.size < MAX_ALLOWED_CONVERSATIONS) selected.add(guid)
      return { ...current, selected, saved: false }
    })
  }, [])

  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    setAttempt((count) => count + 1)
  }, [])

  const review = React.useCallback(() => {
    if (state.status === "ready")
      saveMessagesDraft(allowlistFrom(state.entries, state.selected))
  }, [state])

  return { state, toggle, retry, review }
}

function SkeletonRows() {
  return (
    <div
      role="status"
      aria-label="Loading conversations"
      aria-busy="true"
      className="flex flex-col gap-2"
    >
      {Array.from({ length: 5 }, (_, index) => (
        <Skeleton key={index} className="h-16 w-full" />
      ))}
    </div>
  )
}

function ReaderAlert({
  title,
  children,
  actionLabel,
  onAction,
}: {
  title: string
  children: React.ReactNode
  actionLabel: string
  onAction: () => void
}) {
  return (
    <Alert role="none" variant="destructive">
      <AlertDescription role="alert">
        <strong>{title}</strong> {children}
      </AlertDescription>
      <AlertAction>
        <Button size="sm" variant="outline" onClick={onAction}>
          <RefreshCw aria-hidden />
          {actionLabel}
        </Button>
      </AlertAction>
    </Alert>
  )
}

const yourLabel = (label: AuthenticatorLabel) =>
  label === "passkey" ? "your passkey" : `your ${label}`

const reviewLink = cn(buttonVariants(), "min-h-11 md:min-h-9")

function PendingBanner({
  text,
  label,
  onReview,
}: {
  text: string
  label: AuthenticatorLabel
  onReview: () => void
}) {
  return (
    <Alert role="status">
      <Info aria-hidden />
      <AlertTitle>A change is waiting for {yourLabel(label)}</AlertTitle>
      <AlertDescription>
        {text}. Nothing changes until you sign.
      </AlertDescription>
      <AlertAction>
        <Link
          href={MESSAGES_REVIEW_URL}
          onClick={onReview}
          className={reviewLink}
        >
          Review change
        </Link>
      </AlertAction>
    </Alert>
  )
}

type RowProps = {
  entry: ConversationEntry
  selected: boolean
  locked: boolean
  now: Date
  onToggle: (guid: string) => void
}

const allowLabel = (entry: ConversationEntry) =>
  `Allow ${handlesOf(entry.conversation)}`

/** The phone row: one card that is one checkbox, as tall as a thumb. */
function ConversationCard({
  entry,
  selected,
  locked,
  now,
  onToggle,
}: RowProps) {
  const { conversation } = entry
  return (
    <li>
      <button
        type="button"
        role="checkbox"
        aria-checked={selected}
        aria-label={allowLabel(entry)}
        disabled={locked}
        onClick={() => onToggle(conversation.guid)}
        className="flex min-h-16 w-full items-start gap-3 rounded-xl border bg-card p-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-60"
      >
        <span
          aria-hidden
          className={cn(
            "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-[5px] border",
            selected
              ? "border-primary bg-primary text-primary-foreground"
              : "border-transparent bg-input/90"
          )}
        >
          {selected ? <Check className="size-3.5" /> : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1.5">
          <ConversationName conversation={conversation} />
          <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <ServiceChip service={conversation.service} />
            <span>{typeLabel(conversation)}</span>
            <span>{formatLastActivity(conversation.lastMessageAt, now)}</span>
          </span>
        </span>
        <ChangeChip
          change={rowChange(entry.approved, selected)}
          keepLabel="Allowed"
        />
      </button>
    </li>
  )
}

function ConversationTable({
  entries,
  selected,
  locked,
  now,
  onToggle,
}: Omit<RowProps, "entry" | "selected"> & {
  entries: readonly ConversationEntry[]
  selected: ReadonlySet<string>
}) {
  const full = selected.size >= MAX_ALLOWED_CONVERSATIONS
  return (
    <div className="rounded-xl border bg-card">
      <Table className="[&_td]:align-top [&_td]:whitespace-normal">
        <TableHeader>
          <TableRow>
            <TableHead className="w-10">
              <span className="sr-only">Allow</span>
            </TableHead>
            <TableHead>Conversation</TableHead>
            <TableHead>Service</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Last activity</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {entries.map((entry) => {
            const { conversation } = entry
            const on = selected.has(conversation.guid)
            return (
              <TableRow key={conversation.guid}>
                <TableCell>
                  <Checkbox
                    checked={on}
                    disabled={locked || (full && !on)}
                    aria-label={allowLabel(entry)}
                    onCheckedChange={() => onToggle(conversation.guid)}
                  />
                </TableCell>
                <TableCell>
                  <ConversationName conversation={conversation} />
                </TableCell>
                <TableCell>
                  <ServiceChip service={conversation.service} />
                </TableCell>
                <TableCell>{typeLabel(conversation)}</TableCell>
                <TableCell>
                  {formatLastActivity(conversation.lastMessageAt, now)}
                </TableCell>
                <TableCell>
                  <ChangeChip
                    change={rowChange(entry.approved, on)}
                    keepLabel="Allowed"
                  />
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </div>
  )
}

function MessagesPickerBody({
  state,
  compact,
  label,
  now,
  onToggle,
  onRetry,
  onReview,
}: {
  state: PickerState
  /** Phone layout: a card per conversation instead of the table. */
  compact: boolean
  label: AuthenticatorLabel
  now: Date
  onToggle: (guid: string) => void
  onRetry: () => void
  onReview: () => void
}) {
  switch (state.status) {
    case "loading":
      return <SkeletonRows />
    case "empty":
      return (
        <p role="status" className="text-sm text-muted-foreground">
          No conversations found on this Mac
        </p>
      )
    case "no-access":
      return (
        <ReaderAlert
          title="Full Disk Access is missing"
          actionLabel="Check again"
          onAction={onRetry}
        >
          The Messages reader cannot open the Messages database. Grant it on the
          Mac in System Settings › Privacy &amp; Security.
        </ReaderAlert>
      )
    case "unreachable":
      return (
        <AdminError
          message="Can't reach the Messages reader on the Mac."
          onRetry={onRetry}
        />
      )
    case "ready": {
      const { entries, selected, pending, saved } = state
      const signed = signedGuids(entries)
      const change = listChange(signed, selected)
      const text = changeText(change)
      return (
        <>
          {saved ? (
            <p role="status" data-region="messages-saved" className="text-sm">
              Allowed conversations updated.
            </p>
          ) : null}
          {pending ? (
            <PendingBanner text={text} label={label} onReview={onReview} />
          ) : null}
          <p className="text-sm text-muted-foreground">
            {signed.size} of {entries.length} conversations allowed
          </p>
          {compact ? (
            <ul aria-label="Conversations" className="flex flex-col gap-2">
              {entries.map((entry) => (
                <ConversationCard
                  key={entry.conversation.guid}
                  entry={entry}
                  selected={selected.has(entry.conversation.guid)}
                  locked={
                    pending ||
                    (selected.size >= MAX_ALLOWED_CONVERSATIONS &&
                      !selected.has(entry.conversation.guid))
                  }
                  now={now}
                  onToggle={onToggle}
                />
              ))}
            </ul>
          ) : (
            <ConversationTable
              entries={entries}
              selected={selected}
              locked={pending}
              now={now}
              onToggle={onToggle}
            />
          )}
          {pending ? null : (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
              <p
                role="status"
                data-region="messages-changes"
                className="text-sm"
              >
                {text}
              </p>
              {differs(change) ? (
                <Link
                  href={MESSAGES_REVIEW_URL}
                  onClick={onReview}
                  className={reviewLink}
                >
                  Review change
                </Link>
              ) : (
                <Button disabled className="min-h-11 md:min-h-9">
                  Review change
                </Button>
              )}
            </div>
          )}
        </>
      )
    }
  }
}

function MessagesPickerView() {
  const { state, toggle, retry, review } = useMessagesPicker()
  const label = useAuthenticatorLabel()
  const compact = useIsMobile()
  const [now] = React.useState(() => new Date())
  return (
    <>
      <header className="flex flex-col gap-1">
        <Link
          href="/admin/connectors"
          className="inline-flex min-h-11 items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft aria-hidden className="size-4" />
          Back to Connectors
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">
          Allowed conversations
        </h1>
      </header>
      <div className="flex flex-col gap-4">
        <MessagesPickerBody
          state={state}
          compact={compact}
          label={label}
          now={now}
          onToggle={toggle}
          onRetry={retry}
          onReview={review}
        />
      </div>
    </>
  )
}

export { MessagesPickerBody, MessagesPickerView }
export type { PickerState }
