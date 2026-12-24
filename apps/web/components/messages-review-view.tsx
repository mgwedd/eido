"use client"

import { ArrowLeft, ChevronRight, ScanFace, WifiOff } from "lucide-react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import * as React from "react"
import type {
  GateMessagesAllowlist,
  GateMessagesConversations,
} from "@eido/schemas"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { Skeleton } from "@eido/ui/components/skeleton"
import { useReachability } from "@/components/reachability"
import {
  chatsText,
  LimitNote,
  RowName,
  STICKY_BAR,
  TOUCH,
} from "@/components/messages-parts"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  authenticatorCopy,
  useAuthenticatorLabel,
  type AuthenticatorLabel,
} from "@/lib/authenticator"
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
  MESSAGES_PICKER_URL,
  MESSAGES_SAVED_SEARCH,
  prepareAllowlist,
  signAllowlist,
  type MessagesDevice,
  type PreparedAllowlist,
} from "@/lib/messages-conversations"
import { clearMessagesDraft, readMessagesDraft } from "@/lib/messages-draft"

/** The prepared choice, and the conversations it was read against. */
type Reviewed = { data: GateMessagesConversations; list: PreparedAllowlist }

export type MessagesReviewState =
  | { status: "preparing" }
  | ({ status: "review"; refused: boolean } & Reviewed)
  | ({ status: "waiting" } & Reviewed)
  | ({ status: "signed" } & Reviewed)
  | { status: "failed"; message: string; unreachable: boolean }

const signLabel = (label: AuthenticatorLabel) =>
  label === "passkey" ? "Sign with passkey" : `Sign with ${label}`

/** Everything one part of the change is about, by name and handle. None is left out or cut. */
function PartList({ parts, now }: { parts: readonly RowPart[]; now: Date }) {
  return (
    <ul className="flex flex-col divide-y overflow-hidden rounded-xl border bg-card">
      {parts.map(({ row, chats }) => (
        <li
          key={row.key}
          className="flex flex-col gap-x-4 gap-y-0.5 px-3 py-2.5 @lg:flex-row @lg:items-center @lg:justify-between"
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
    <section aria-labelledby={heading} className="flex flex-col gap-2">
      <h2 id={heading} className="text-sm font-medium">
        {props.title} {count}
      </h2>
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
      <CollapsibleTrigger className="group/fold flex min-h-11 items-center gap-1 self-start text-sm font-medium md:min-h-9">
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
  if (state.status === "failed")
    return (
      <p role="alert" className="flex items-center gap-2 text-sm">
        {state.unreachable ? (
          <WifiOff aria-hidden className="size-4 shrink-0" />
        ) : null}
        {state.message}
      </p>
    )

  const { data, list } = state
  const { allowlist } = list.prepared
  const change = changeOf(
    data.allowlist,
    allowlist,
    data.conversations,
    rowsOf(data.conversations)
  )
  const { opens, closes, stays, excepted, unlisted } = change
  const waiting = state.status === "waiting"
  const signed = state.status === "signed"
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
      <section aria-label="Sign" className={STICKY_BAR}>
        <p className="min-w-0 flex-1 basis-40 text-sm">
          <span role="status" className="block">
            {signed
              ? "Signed. Your choice is in use."
              : waiting
                ? `Waiting for ${authenticatorCopy(label).waitingFor}…`
                : "Nothing changes until you sign."}
          </span>
          <span className="text-xs text-muted-foreground">
            Challenge{" "}
            <span data-region="messages-challenge" className="font-mono">
              {challengeCode(list.challenge)}
            </span>
          </span>
        </p>
        {signed ? (
          <Button type="button" className={TOUCH} onClick={onDone}>
            Done
          </Button>
        ) : (
          <>
            <Button
              type="button"
              variant="ghost"
              className={TOUCH}
              onClick={onCancel}
            >
              Cancel
            </Button>
            <Button
              type="button"
              className={TOUCH}
              disabled={waiting || !reachable}
              aria-busy={waiting}
              onClick={onSign}
            >
              <ScanFace aria-hidden />
              {waiting ? `Waiting for ${label}…` : signLabel(label)}
            </Button>
          </>
        )}
      </section>
    </div>
  )
}

const toUnlock = () =>
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )

/** Reads the conversations, prepares the kept choice for signing, then signs on request. */
function useMessagesReview(device?: MessagesDevice) {
  const [state, setState] = React.useState<MessagesReviewState>({
    status: "preparing",
  })
  const signing = React.useRef<AbortController | null>(null)

  React.useEffect(() => {
    const controller = new AbortController()
    const settle = (next: MessagesReviewState) => {
      if (!controller.signal.aborted) setState(next)
    }
    const fail = (message: string, unreachable: boolean) =>
      settle({ status: "failed", message, unreachable })
    const prepare = async (draft: GateMessagesAllowlist) => {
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
        })
      else if (prepared.expired) toUnlock()
      else fail(prepared.message, prepared.unreachable)
    }
    const draft = readMessagesDraft()
    if (draft === undefined) window.location.replace(MESSAGES_PICKER_URL)
    else void prepare(draft)
    return () => controller.abort()
  }, [])

  React.useEffect(() => () => signing.current?.abort(), [])

  const sign = React.useCallback(() => {
    if (state.status !== "review") return
    const { data, list } = state
    const controller = new AbortController()
    signing.current = controller
    setState({ status: "waiting", data, list })
    void signAllowlist(
      list,
      device ?? browserMessagesDevice(),
      controller.signal
    ).then((outcome) => {
      if (outcome.ok) {
        clearMessagesDraft()
        setState({ status: "signed", data, list })
      } else if (outcome.expired) toUnlock()
      else if ("cancelled" in outcome)
        setState({ status: "review", refused: false, data, list })
      else if ("refused" in outcome)
        setState({ status: "review", refused: true, data, list })
      else
        setState({
          status: "failed",
          message: outcome.message,
          unreachable: outcome.unreachable,
        })
    })
  }, [state, device])

  /** Discards the kept choice; the picker is the next page, so only the prompt needs closing. */
  const cancel = React.useCallback(() => {
    clearMessagesDraft()
    signing.current?.abort()
  }, [])

  return { state, sign, cancel }
}

export function MessagesReviewView({ device }: { device?: MessagesDevice }) {
  const { state, sign, cancel } = useMessagesReview(device)
  const label = useAuthenticatorLabel()
  const reachable = useReachability() === "reachable"
  const router = useRouter()
  const [now] = React.useState(() => new Date())
  return (
    <>
      <header className="flex flex-col gap-1">
        <Link
          href={MESSAGES_PICKER_URL}
          className="inline-flex min-h-11 items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft aria-hidden className="size-4" />
          Back
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Review change</h1>
      </header>
      <div className="flex max-w-3xl flex-col gap-4">
        <MessagesReview
          state={state}
          label={label}
          reachable={reachable}
          now={now}
          onSign={sign}
          onCancel={() => {
            cancel()
            router.push(MESSAGES_PICKER_URL)
          }}
          onDone={() =>
            router.push(`${MESSAGES_PICKER_URL}${MESSAGES_SAVED_SEARCH}`)
          }
        />
      </div>
    </>
  )
}
