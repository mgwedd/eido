"use client"

import * as React from "react"
import {
  confirmFor,
  type AccessConfirm,
  type CoreApiMailSender,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { goToUnlock } from "@/components/approval-parts"
import { Note } from "@/components/replies/parts"
import { ApproveButton, type Signing } from "@/components/replies/reply-box"
import { useSecondPressOver } from "@/hooks/use-second-press"
import { isOver } from "@/lib/approval/sign"
import {
  approvalText,
  signArchive,
  type ArchiveOnScreen,
} from "@/lib/replies/approve"
import { markSender, proposeArchive, refusalText } from "@/lib/replies/core"
import { phaseOfIntent } from "@/lib/replies/phase"
import { archiveLabel, count } from "@/lib/replies/waiter"
import { rejectIntent } from "@/lib/queue/api"
import { thingHref } from "@/lib/things"

const QUIET = "min-h-11 px-3 text-muted-foreground"
const ARCHIVE_KIND = "email.archive"
/** What the button says it takes, before the gate has the archive. */
const ARCHIVE = confirmFor(ARCHIVE_KIND, false)
const NOTHING = "Nothing was archived."

/** Said above the list, since what it is about may have left the list. */
export interface Said {
  text: string
  alert: boolean
  /** The intent that "What eido did" has more on. */
  intentId?: string
}

type Archive =
  | { step: "idle"; note: string | null }
  | { step: "working" }
  /** The gate holds an archive of `count` messages, and nothing is signed. */
  | {
      step: "held"
      intentId: string
      count: number
      strength: AccessConfirm
      note: string
    }

/** What can be done about everything one sender sends. */
export function SenderActions({
  address,
  name,
  sender,
  owes,
  notImportant,
  signing,
  onChanged,
  onStale,
  onSaid,
}: {
  address: string
  name: string
  /** Their mail in the list, which knows how much of it can be archived. */
  sender: CoreApiMailSender | undefined
  /** The owner owes them a reply, which a mark drops. */
  owes: boolean
  notImportant: boolean
  signing: Signing
  /** What the gate holds may have changed. */
  onChanged: () => void
  /** The gate names other messages than the list, so the list is read again. */
  onStale: () => void
  /** Something was done, so the list is read again. */
  onSaid: (said: Said) => void
}) {
  const [archive, setArchive] = React.useState<Archive>({
    step: "idle",
    note: null,
  })
  const [marking, setMarking] = React.useState<
    { step: "idle" | "sure" | "saving" } | { step: "failed"; note: string }
  >({ step: "idle" })
  const busy = React.useRef(false)
  const takes = sender?.archive ?? null
  // It comes up where the button that asked for it was.
  const pressable = useSecondPressOver(
    archive.step === "held" ? archive : null,
    true
  )

  const once = (action: () => Promise<void>) => {
    if (busy.current) return
    busy.current = true
    void action().finally(() => {
      busy.current = false
      onChanged()
    })
  }

  const decided = (intentId: string) => {
    setArchive({ step: "idle", note: null })
    onSaid({ text: "This was already decided.", alert: true, intentId })
  }

  const approve = async (
    intentId: string,
    shown: ArchiveOnScreen,
    strength: AccessConfirm
  ) => {
    const { messages } = shown
    const outcome = await signArchive(intentId, shown)
    if (outcome.status === "different") {
      onStale()
      return setArchive({
        step: "held",
        intentId,
        count: outcome.count,
        strength: outcome.strength,
        note:
          outcome.count === messages
            ? `${NOTHING} These are other messages than the list had. Check it, then press again.`
            : `${NOTHING} This takes ${count(outcome.count, "message")}, not ${String(messages)}. Press again if that is right.`,
      })
    }
    if (outcome.status === "failed") {
      if (outcome.code === "unauthenticated") return goToUnlock()
      if (isOver(outcome.code)) return decided(intentId)
      return setArchive({
        step: "held",
        intentId,
        count: messages,
        strength: outcome.strength ?? strength,
        note: approvalText(outcome.code, NOTHING),
      })
    }
    setArchive({ step: "idle", note: null })
    const { execution } = outcome
    onSaid(
      execution === "executed"
        ? {
            text: `Archived ${count(messages, "message")} from ${name}.`,
            alert: false,
            intentId,
          }
        : execution === "refused"
          ? {
              text: `eido did not do it. ${NOTHING}`,
              alert: true,
              intentId,
            }
          : { text: "The archive is not confirmed.", alert: true, intentId }
    )
  }

  const start = (shown: ArchiveOnScreen) =>
    once(async () => {
      setArchive({ step: "working" })
      const answer = await proposeArchive({ address })
      if (!answer.ok) {
        if (answer.reason === "unauthenticated") return goToUnlock()
        return setArchive({
          step: "idle",
          note: refusalText(answer.reason, "archived"),
        })
      }
      const { intentId, state } = answer.value
      const { step } = phaseOfIntent({ intentId, state })
      if (step === "held") return approve(intentId, shown, ARCHIVE)
      if (step === "done") return decided(intentId)
      setArchive({
        step: "idle",
        note: refusalText("gate_refused", "archived"),
      })
    })

  const discard = (held: Extract<Archive, { step: "held" }>) =>
    once(async () => {
      const result = await rejectIntent(held.intentId)
      if (result.ok) return setArchive({ step: "idle", note: null })
      if (result.error.code === "unauthenticated") return goToUnlock()
      if (isOver(result.error.code)) return decided(held.intentId)
      setArchive({ ...held, note: "It was not discarded. Try again." })
    })

  const mark = (to: boolean) =>
    once(async () => {
      setMarking({ step: "saving" })
      const answer = await markSender({ address, notImportant: to })
      if (!answer.ok) {
        if (answer.reason === "unauthenticated") return goToUnlock()
        return setMarking({
          step: "failed",
          note: refusalText(answer.reason, "changed"),
        })
      }
      setMarking({ step: "idle" })
      const { dismissed } = answer.value
      onSaid({
        alert: false,
        text: [
          to
            ? `${name} is not important now.`
            : `${name} is back with the other mail.`,
          ...(dismissed === 0
            ? []
            : [`${count(dismissed, "reply", "replies")} dropped.`]),
        ].join(" "),
      })
    })

  const note =
    archive.step === "working"
      ? null
      : (archive.note ?? (marking.step === "failed" ? marking.note : null))
  const returnTo = thingHref("replies", {})
  return (
    <div className="flex flex-col gap-2">
      <div className="-mx-3 flex flex-wrap items-center">
        {sender !== undefined && takes !== null ? (
          archive.step === "held" ? (
            <>
              <ApproveButton
                variant="ghost"
                className={QUIET}
                action={`Archive ${String(archive.count)}`}
                kind={ARCHIVE_KIND}
                strength={archive.strength}
                signing={signing}
                returnTo={returnTo}
                disabled={!pressable}
                onConfirm={() =>
                  once(() =>
                    // The list was read again since, and the button says what the gate holds.
                    approve(
                      archive.intentId,
                      { ...takes, messages: archive.count },
                      archive.strength
                    )
                  )
                }
              />
              <Button
                variant="ghost"
                className={QUIET}
                disabled={signing.offline}
                onClick={() => discard(archive)}
              >
                Discard
              </Button>
            </>
          ) : (
            <ApproveButton
              variant="ghost"
              className={QUIET}
              action={archiveLabel(takes.messages, sender.archivable)}
              kind={ARCHIVE_KIND}
              strength={ARCHIVE}
              signing={signing}
              returnTo={returnTo}
              busy={archive.step === "working"}
              onConfirm={() => start(takes)}
            />
          )
        ) : null}
        {marking.step === "sure" ? null : (
          <Button
            variant="ghost"
            className={QUIET}
            disabled={signing.offline || marking.step === "saving"}
            aria-label={`${notImportant ? "Important again" : "Not important"}: ${name}`}
            onClick={() => {
              // A dropped reply cannot be brought back, so it is said before and not after.
              if (!notImportant && owes) setMarking({ step: "sure" })
              else mark(!notImportant)
            }}
          >
            {notImportant ? "Important again" : "Not important"}
          </Button>
        )}
      </div>
      {marking.step === "sure" ? (
        <div className="flex flex-wrap items-center gap-2">
          <Note>This also drops what you owe {name}, for good.</Note>
          <Button
            variant="outline"
            className="min-h-11 px-4"
            onClick={() => mark(true)}
          >
            Drop
          </Button>
          <Button
            variant="ghost"
            className={QUIET}
            onClick={() => setMarking({ step: "idle" })}
          >
            Keep
          </Button>
        </div>
      ) : null}
      {note === null ? null : <Note alert>{note}</Note>}
    </div>
  )
}
