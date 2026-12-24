"use client"

import { ChevronRight, WifiOff } from "lucide-react"
import * as React from "react"
import type { AccessConfirm, GateMessagesConversations } from "@eido/schemas"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { Skeleton } from "@eido/ui/components/skeleton"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import {
  ChangeBar,
  chatsText,
  LimitNote,
  RowName,
} from "@/components/messages-parts"
import { useReachability } from "@/components/reachability"
import { useOpenThing } from "@/components/things/context"
import { closeSetting, outcomeMessage } from "@/lib/ask-settings"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  authenticatorCopy,
  useAuthenticatorLabel,
  type AuthenticatorLabel,
} from "@/lib/authenticator"
import { connectionsChanged } from "@/lib/connections"
import { challengeCode } from "@/lib/file-roots"
import {
  allowlistOf,
  changeOf,
  choiceOf,
  rowsOf,
  ruleText,
  type RowPart,
} from "@/lib/messages-choice"
import {
  browserMessagesDevice,
  loadConversations,
  MESSAGES_FAILURES,
  prepareAllowlist,
  signAllowlist,
  type MessagesDevice,
  type PreparedAllowlist,
} from "@/lib/messages-conversations"
import {
  clearMessagesDraft,
  onMessagesReview,
  readMessagesDraft,
} from "@/lib/messages-draft"
import { changeStrength } from "@/lib/narrow"

/** The prepared choice, the conversations it was read against, and how it is confirmed. */
type Reviewed = {
  data: GateMessagesConversations
  list: PreparedAllowlist
  /** A tap when it opens no more than what is in force, now or later. */
  strength: AccessConfirm
}

export type MessagesReviewState =
  | { status: "preparing" }
  /** No choice waits: it was confirmed, cancelled or never made. */
  | { status: "empty" }
  | ({ status: "review"; refused: boolean } & Reviewed)
  | ({ status: "waiting" } & Reviewed)
  | ({ status: "done" } & Reviewed)
  | { status: "failed"; message: string; unreachable: boolean }

/** Everything one part of the change is about, by name and handle. None is left out or cut. */
function PartList({ parts, now }: { parts: readonly RowPart[]; now: Date }) {
  return (
    <ul className="flex flex-col divide-y">
      {parts.map(({ row, chats }) => (
        <li
          key={row.key}
          className="flex flex-col gap-x-4 gap-y-0.5 py-2.5 @lg:flex-row @lg:items-center @lg:justify-between"
        >
          <RowName row={row} />
          <span className="shrink-0 text-xs text-muted-foreground">
            {chatsText(chats, now)}
          </span>
        </li>
      ))}
    </ul>
  )
}

type PartProps = {
  title: string
  parts: readonly RowPart[]
  now: Date
  /** Conversations of this part that Messages does not list now, so they have no name. */
  unlisted?: number
}

const partCount = ({ parts, unlisted = 0 }: PartProps) =>
  parts.length + unlisted

function PartRows({ parts, now, unlisted = 0 }: PartProps) {
  return (
    <>
      {parts.length === 0 ? null : <PartList parts={parts} now={now} />}
      {unlisted === 0 ? null : (
        <p className="text-sm text-muted-foreground">
          {unlisted === 1
            ? "1 chat is not in Messages now."
            : `${unlisted} chats are not in Messages now.`}
        </p>
      )}
    </>
  )
}

function Part(props: PartProps) {
  const heading = React.useId()
  const count = partCount(props)
  if (count === 0) return null
  return (
    <section aria-labelledby={heading} className="flex flex-col gap-1">
      <h3 id={heading} className="text-sm font-medium">
        {props.title} {count}
      </h3>
      <PartRows {...props} />
    </section>
  )
}

/** A part that is no change: its count, and its rows on request. */
function FoldedPart(props: PartProps) {
  const count = partCount(props)
  if (count === 0) return null
  return (
    <Collapsible className="flex flex-col gap-2">
      <CollapsibleTrigger className="group/fold flex min-h-11 items-center gap-1 self-start text-sm font-medium">
        <ChevronRight
          aria-hidden
          className="size-4 transition-transform group-data-panel-open/fold:rotate-90"
        />
        {props.title} {count}
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-2">
        <PartRows {...props} />
      </CollapsibleContent>
    </Collapsible>
  )
}

/**
 * What signing does, before the passkey: every person and group that opens or closes, the rule in
 * one sentence, and the way to sign or leave. Names come from `data`, never from the draft.
 */
export function MessagesReview({
  state,
  label,
  reachable,
  now,
  onSign,
  onCancel,
  onDone,
}: {
  state: MessagesReviewState
  label: AuthenticatorLabel
  reachable: boolean
  now: Date
  onSign: () => void
  onCancel: () => void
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
          <Skeleton key={index} className="h-14 w-full" />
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
          Choose who
        </Button>
      </>
    )

  const { data, list, strength } = state
  const { allowlist } = list.prepared
  const change = changeOf(
    data.allowlist,
    allowlist,
    data.conversations,
    rowsOf(data.conversations)
  )
  const { opens, closes, stays, excepted, unlisted } = change
  const waiting = state.status === "waiting"
  const done = state.status === "done"
  const tap = strength === "tap"
  const statusText = () => {
    if (done) return "Your choice is in use."
    if (tap)
      // Under a full list, closing one can let in the next one of the rule.
      return opens.length === 0
        ? "Nothing more opens, so no passkey is needed."
        : "No passkey is needed."
    return waiting
      ? `Waiting for ${authenticatorCopy(label).waitingFor}…`
      : "Nothing changes until you sign."
  }
  return (
    <div className="@container flex flex-col gap-4">
      <p data-region="messages-rule" className="text-sm">
        {ruleText(allowlist, data.allowlist, excepted)}
      </p>
      <LimitNote
        count={
          [...opens, ...stays].flatMap(({ chats }) => chats).length +
          unlisted.stays
        }
        everyone={allowlist.everyoneWrittenTo === true}
      />
      {state.status === "review" && state.refused ? (
        <Alert role="none" variant="destructive">
          <AlertDescription role="alert">
            <strong>The {label} was not accepted</strong> Nothing changed. Sign
            again to apply the choice.
          </AlertDescription>
        </Alert>
      ) : null}
      <Part title="Opens" parts={opens} now={now} />
      <Part
        title="Closes"
        parts={closes}
        now={now}
        unlisted={unlisted.closes}
      />
      <FoldedPart
        title="Stays"
        parts={stays}
        now={now}
        unlisted={unlisted.stays}
      />
      <FoldedPart title="Not opened by the rule" parts={excepted} now={now} />
      <ChangeBar label="Confirm">
        <div className="min-w-0 flex-1 basis-40 text-sm">
          <p role="status">{statusText()}</p>
          {tap || done ? null : (
            <p className="text-xs text-muted-foreground">
              Challenge{" "}
              <span data-region="messages-challenge" className="font-mono">
                {challengeCode(list.challenge)}
              </span>
            </p>
          )}
        </div>
        {done ? (
          <Button type="button" className="min-h-11" onClick={onDone}>
            Done
          </Button>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              disabled={tap && waiting}
              onClick={onCancel}
            >
              Cancel
            </Button>
            <ConfirmButton
              strength={strength}
              action={tap ? "Save" : "Sign"}
              className="min-h-11"
              busy={waiting}
              disabled={!reachable}
              onConfirm={onSign}
            />
          </div>
        )}
      </ChangeBar>
    </div>
  )
}

const toUnlock = () =>
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )

/** Reads the conversations, prepares the kept choice, then signs or saves it on request. */
function useMessagesReview(device?: MessagesDevice) {
  const [state, setState] = React.useState<MessagesReviewState>({
    status: "preparing",
  })
  const [attempt, setAttempt] = React.useState(0)
  const signing = React.useRef<AbortController | null>(null)

  React.useEffect(() => {
    const controller = new AbortController()
    const settle = (next: MessagesReviewState) => {
      if (!controller.signal.aborted) setState(next)
    }
    const fail = (message: string, unreachable: boolean) =>
      settle({ status: "failed", message, unreachable })
    void (async () => {
      const draft = readMessagesDraft()
      if (draft === undefined) return settle({ status: "empty" })
      const load = await loadConversations(controller.signal)
      if (controller.signal.aborted) return
      if (load.status === "expired") return toUnlock()
      if (load.status === "no-access")
        return fail(MESSAGES_FAILURES.noAccess, false)
      if (load.status === "unreachable")
        return fail(MESSAGES_FAILURES.readerDown, true)
      // What is signed is the kept choice as the reader reports its conversations now.
      const data = load.value
      const prepared = await prepareAllowlist(
        allowlistOf(choiceOf(draft), data.conversations, data.allowlist),
        controller.signal
      )
      if (controller.signal.aborted) return
      if (prepared.ok)
        settle({
          status: "review",
          refused: false,
          data,
          list: prepared.value,
          strength: changeStrength(
            "messages-conversations",
            data.allowlist,
            prepared.value.prepared.allowlist
          ),
        })
      else if (prepared.expired) toUnlock()
      else fail(prepared.message, prepared.unreachable)
    })()
    return () => controller.abort()
  }, [attempt])

  // The card stays open under the picker, so the next choice handed over is read here.
  React.useEffect(
    () =>
      onMessagesReview(() => {
        signing.current?.abort()
        setState({ status: "preparing" })
        setAttempt((count) => count + 1)
      }),
    []
  )
  React.useEffect(() => () => signing.current?.abort(), [])

  const confirm = React.useCallback(() => {
    if (state.status !== "review") return
    const { data, list, strength } = state
    const reviewed = { data, list, strength }
    const controller = new AbortController()
    signing.current = controller
    /** What was sent still counts after the card moved on, but shows nothing here any more. */
    const settle = (next: MessagesReviewState) => {
      if (!controller.signal.aborted) setState(next)
    }
    const stored = () => {
      // By then the kept choice can be the next one.
      if (!controller.signal.aborted) clearMessagesDraft()
      settle({ status: "done", ...reviewed })
      connectionsChanged()
    }
    setState({ status: "waiting", ...reviewed })
    if (strength === "tap") {
      void closeSetting("messages-conversations", list.prepared.allowlist).then(
        (outcome) => {
          if (outcome.status === "closed") stored()
          else if (outcome.status === "opens")
            settle({
              status: "review",
              refused: false,
              data,
              list,
              strength: "passkey",
            })
          else if (outcome.status === "expired") toUnlock()
          else
            settle({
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
      if (outcome.ok) stored()
      else if (outcome.expired) toUnlock()
      else if ("cancelled" in outcome)
        settle({ status: "review", refused: false, ...reviewed })
      else if ("refused" in outcome)
        settle({ status: "review", refused: true, ...reviewed })
      else
        settle({
          status: "failed",
          message: outcome.message,
          unreachable: outcome.unreachable,
        })
    })
  }, [state, device])

  /** Discards the prepared choice, so this card can no longer sign it, and closes the prompt. */
  const cancel = React.useCallback(() => {
    clearMessagesDraft()
    signing.current?.abort()
    setState({ status: "empty" })
    connectionsChanged()
  }, [])

  return { state, confirm, cancel }
}

export function MessagesReviewView({ device }: { device?: MessagesDevice }) {
  const open = useOpenThing()
  const { state, confirm, cancel } = useMessagesReview(device)
  const label = useAuthenticatorLabel()
  const reachable = useReachability() === "reachable"
  const [now] = React.useState(() => new Date())
  const picker = (saved: boolean) =>
    open("messages", saved ? { saved: "1" } : {}, { full: true })
  return (
    <MessagesReview
      state={state}
      label={label}
      reachable={reachable}
      now={now}
      onSign={confirm}
      onCancel={() => {
        cancel()
        picker(false)
      }}
      onDone={() => picker(state.status === "done")}
    />
  )
}
