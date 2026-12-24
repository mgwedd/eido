"use client"

import { WifiOff } from "lucide-react"
import * as React from "react"

import type { AccessConfirm } from "@eido/schemas"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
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
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { useReachability } from "@/components/reachability"
import { closeSetting, outcomeMessage } from "@/lib/ask-settings"
import { changeStrength } from "@/lib/narrow"
import {
  ChangeChip,
  ConversationName,
  ServiceChip,
} from "@/components/messages-parts"
import { useOpenThing } from "@/components/things/context"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  authenticatorCopy,
  useAuthenticatorLabel,
  type AuthenticatorLabel,
} from "@/lib/authenticator"
import { connectionsChanged } from "@/lib/connections"
import { challengeCode } from "@/lib/file-roots"
import {
  allowlistFrom,
  browserMessagesDevice,
  loadConversations,
  MESSAGES_FAILURES,
  prepareAllowlist,
  reviewRows,
  signAllowlist,
  signedGuids,
  type MessagesDevice,
  type PreparedAllowlist,
  type ReviewRow,
} from "@/lib/messages-conversations"
import { clearMessagesDraft, readMessagesDraft } from "@/lib/messages-draft"

type ReviewList = {
  rows: readonly ReviewRow[]
  list: PreparedAllowlist
  strength: AccessConfirm
}

type MessagesReviewState =
  | { status: "preparing" }
  /** No edited list waits: it was signed, cancelled or never made. */
  | { status: "empty" }
  | ({ status: "review"; refused: boolean } & ReviewList)
  | ({ status: "waiting" } & ReviewList)
  | ({ status: "signed" } & ReviewList)
  | { status: "failed"; message: string; unreachable: boolean }

const toUnlock = () =>
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`

/** Reads the conversations, prepares the edited list for signing, then signs on request. */
function useMessagesReview(device?: MessagesDevice) {
  const [state, setState] = React.useState<MessagesReviewState>({
    status: "preparing",
  })
  const signing = React.useRef<AbortController | null>(null)
  const cancelled = React.useRef(false)

  React.useEffect(() => {
    const controller = new AbortController()
    const settle = (next: MessagesReviewState) => {
      if (!controller.signal.aborted) setState(next)
    }
    void (async () => {
      const draft = readMessagesDraft()
      if (draft === undefined) return settle({ status: "empty" })
      const load = await loadConversations(controller.signal)
      if (controller.signal.aborted) return
      if (load.status === "expired") return toUnlock()
      if (load.status === "no-access")
        return settle({
          status: "failed",
          message: MESSAGES_FAILURES.noAccess,
          unreachable: false,
        })
      if (load.status === "unreachable")
        return settle({
          status: "failed",
          message: MESSAGES_FAILURES.readerDown,
          unreachable: true,
        })
      // The list to sign is the edited one as the reader reports its conversations now.
      const request = allowlistFrom(
        load.conversations,
        new Set(draft.conversations)
      )
      const prepared = await prepareAllowlist(request, controller.signal)
      if (controller.signal.aborted) return
      if (prepared.ok)
        settle({
          status: "review",
          refused: false,
          rows: reviewRows(load.conversations, request),
          list: prepared.value,
          strength: changeStrength(
            "messages-conversations",
            allowlistFrom(load.conversations, signedGuids(load.conversations)),
            prepared.value.prepared.allowlist
          ),
        })
      else if (prepared.expired) toUnlock()
      else
        settle({
          status: "failed",
          message: prepared.message,
          unreachable: prepared.unreachable,
        })
    })()
    return () => controller.abort()
  }, [])

  React.useEffect(() => () => signing.current?.abort(), [])

  const sign = React.useCallback(() => {
    if (state.status !== "review") return
    const { rows, list, strength } = state
    const review = { rows, list, strength }
    const controller = new AbortController()
    signing.current = controller
    setState({ status: "waiting", ...review })
    if (strength === "tap") {
      void closeSetting("messages-conversations", list.prepared.allowlist).then(
        (outcome) => {
          if (outcome.status === "closed") {
            clearMessagesDraft()
            setState({ status: "signed", ...review })
            connectionsChanged()
          } else if (outcome.status === "opens")
            setState({
              status: "review",
              refused: false,
              ...review,
              strength: "passkey",
            })
          else if (outcome.status === "expired") toUnlock()
          else
            setState({
              status: "failed",
              message: outcomeMessage(outcome).text,
              unreachable: outcome.status === "unreachable",
            })
        }
      )
      return
    }
    void signAllowlist(
      list,
      device ?? browserMessagesDevice(),
      controller.signal
    ).then((outcome) => {
      if (cancelled.current) return
      if (outcome.ok) {
        clearMessagesDraft()
        setState({ status: "signed", ...review })
        connectionsChanged()
      } else if (outcome.expired) toUnlock()
      else if ("cancelled" in outcome)
        setState({ status: "review", refused: false, ...review })
      else if ("refused" in outcome)
        setState({ status: "review", refused: true, ...review })
      else
        setState({
          status: "failed",
          message: outcome.message,
          unreachable: outcome.unreachable,
        })
    })
  }, [state, device])

  /** Discards the prepared list, so this card can no longer sign it, and closes the prompt. */
  const cancel = React.useCallback(() => {
    clearMessagesDraft()
    cancelled.current = true
    signing.current?.abort()
    setState({ status: "empty" })
    connectionsChanged()
  }, [])

  return { state, sign, cancel }
}

function ReviewRows({
  rows,
  compact,
}: {
  rows: readonly ReviewRow[]
  compact: boolean
}) {
  if (compact)
    return (
      <ul aria-label="Conversations" className="flex flex-col gap-2">
        {rows.map(({ conversation, change }) => (
          <li
            key={conversation.guid}
            className="flex items-start gap-3 rounded-xl border p-3"
          >
            <span className="flex min-w-0 flex-1 flex-col gap-1.5">
              <ConversationName conversation={conversation} />
              <span className="flex flex-wrap items-center gap-2">
                <ServiceChip service={conversation.service} />
              </span>
            </span>
            <ChangeChip change={change} keepLabel="Keeping" />
          </li>
        ))}
      </ul>
    )
  return (
    <div>
      <Table className="[&_td]:align-top [&_td]:whitespace-normal">
        <TableHeader>
          <TableRow>
            <TableHead>Conversation</TableHead>
            <TableHead>Service</TableHead>
            <TableHead>Change</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(({ conversation, change }) => (
            <TableRow key={conversation.guid}>
              <TableCell>
                <ConversationName conversation={conversation} />
              </TableCell>
              <TableCell>
                <ServiceChip service={conversation.service} />
              </TableCell>
              <TableCell>
                <ChangeChip change={change} keepLabel="Keeping" />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

const allowedCount = (rows: readonly ReviewRow[]) =>
  rows.filter((row) => row.change !== "removing").length

function MessagesReviewBody({
  state,
  compact,
  label,
  reachable,
  onSign,
  onCancel,
  onDone,
}: {
  state: MessagesReviewState
  /** Phone layout: cards, and no "What you sign" card. */
  compact: boolean
  label: AuthenticatorLabel
  reachable: boolean
  onSign: () => void
  onCancel: () => void
  /** Back to the picker, once there is nothing left to sign. */
  onDone: () => void
}) {
  if (state.status === "preparing")
    return (
      <div
        role="status"
        aria-label="Preparing the change"
        aria-busy="true"
        className="flex flex-col gap-2"
      >
        {Array.from({ length: 3 }, (_, index) => (
          <Skeleton key={index} className="h-16 w-full" />
        ))}
      </div>
    )
  if (state.status === "empty" || state.status === "failed")
    return (
      <>
        <p
          role={state.status === "failed" ? "alert" : "status"}
          className="flex items-center gap-2 text-sm"
        >
          {state.status === "failed" && state.unreachable ? (
            <WifiOff aria-hidden className="size-4 shrink-0" />
          ) : null}
          {state.status === "failed"
            ? state.message
            : "There is no change to review."}
        </p>
        <Button
          variant="outline"
          className="min-h-11 self-start"
          onClick={onDone}
        >
          Choose conversations
        </Button>
      </>
    )

  const { rows, list } = state
  const waiting = state.status === "waiting"
  const signed = state.status === "signed"
  const tap = state.strength === "tap"
  const allowed = plural(allowedCount(rows), "conversation", "conversations")
  const subtitle = signed
    ? tap
      ? "Allowed conversations updated."
      : "Signed. Allowed conversations updated."
    : tap
      ? `${allowed} will stay allowed. Nothing is added, so no passkey is needed.`
      : waiting
        ? `Waiting for ${authenticatorCopy(label).waitingFor}…`
        : `${allowed} will be allowed · check the list, then sign.`
  return (
    <>
      <p role="status" className="text-sm text-muted-foreground">
        {subtitle}
      </p>
      {state.status === "review" && state.refused ? (
        <Alert role="none" variant="destructive">
          <AlertDescription role="alert">
            <strong>The {label} was not accepted</strong> Nothing changed. Sign
            again to apply the list.
          </AlertDescription>
        </Alert>
      ) : null}
      <ReviewRows rows={rows} compact={compact} />
      {compact ? null : (
        <div className="flex flex-col gap-1">
          <h3 className="text-sm font-semibold">
            {tap ? "What changes" : "What you sign"}
          </h3>
          <p className="text-sm text-muted-foreground">
            The gate replaces the whole list. Conversations not listed here stop
            being readable.
          </p>
        </div>
      )}
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        {tap ? (
          <span />
        ) : (
          <p className="text-sm">
            <span className="text-muted-foreground">
              {compact ? "Challenge " : "Challenge · "}
            </span>
            <span className="font-mono">{challengeCode(list.challenge)}</span>
          </p>
        )}
        <div className="flex flex-col-reverse gap-2 md:flex-row">
          {signed ? (
            <Button className="min-h-11" onClick={onDone}>
              Done
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                className="min-h-11"
                disabled={tap && waiting}
                onClick={onCancel}
              >
                Cancel
              </Button>
              <ConfirmButton
                strength={state.strength}
                action={tap ? "Save" : "Sign"}
                className="min-h-11"
                busy={waiting}
                disabled={!reachable}
                onConfirm={onSign}
              />
            </>
          )}
        </div>
      </div>
    </>
  )
}

function MessagesReviewView({ device }: { device?: MessagesDevice }) {
  const open = useOpenThing()
  const { state, sign, cancel } = useMessagesReview(device)
  const label = useAuthenticatorLabel()
  const reachable = useReachability() === "reachable"
  const compact = useIsMobile()
  const picker = (saved: boolean) =>
    open("messages", saved ? { saved: "1" } : {}, { full: true })
  return (
    <div className="flex flex-col gap-4">
      <MessagesReviewBody
        state={state}
        compact={compact}
        label={label}
        reachable={reachable}
        onSign={sign}
        onCancel={() => {
          cancel()
          picker(false)
        }}
        onDone={() => picker(state.status === "signed")}
      />
    </div>
  )
}

export { MessagesReviewBody, MessagesReviewView }
export type { MessagesReviewState }
