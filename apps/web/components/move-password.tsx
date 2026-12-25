"use client"

import * as React from "react"
import Link from "next/link"
import { ExternalLink } from "lucide-react"

import type { PasswordTidyAct } from "@eido/schemas"
import { Button, buttonVariants } from "@eido/ui/components/button"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { Skeleton } from "@eido/ui/components/skeleton"
import { goToUnlock } from "@/components/approval-parts"
import { ReadProblem } from "@/components/day-section"
import { InfoTip } from "@/components/info-tip"
import { RemindersOff, usePasswordNotice } from "@/components/password-notice"
import { Note } from "@/components/replies/parts"
import { useOpenThing } from "@/components/things/context"
import { Dot, Rest, ThingRow, ThingRows } from "@/components/things/marks"
import { useSecondPressOver, useStillFirst } from "@/hooks/use-second-press"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { formatDocumentDate } from "@/lib/documents"
import {
  MANAGER_IDS,
  asManager,
  chooseManager,
  itemTitle,
  loadPasswordItem,
  managerToOpen,
  proposeTidy,
  putPasswordAway,
  readChosenManager,
  sourceWords,
  type PasswordItem,
  type ManagerId,
} from "@/lib/passwords"
import { refusalText, type Refusal } from "@/lib/replies/core"
import { thingHref } from "@/lib/things"

/** Where a password was found: which item, what kind and when. Never the password. */
function ItemRow({
  item,
  open,
  children,
}: {
  item: PasswordItem
  open: boolean
  children?: React.ReactNode
}) {
  const { what } = sourceWords(item.source)
  return (
    <ThingRow
      mark={<Dot mark={open ? "waits" : "so"} />}
      title={itemTitle(item)}
      detail={[
        `A password is written in this ${what}`,
        // Without a title, the day stands in its place.
        ...(item.occurredAt === undefined || item.title === undefined
          ? []
          : [formatDocumentDate(item.occurredAt)]),
      ].join(" · ")}
    >
      {children}
    </ThingRow>
  )
}

/** Picks the owner's password manager and opens it. The pick stays on this device. */
function OpenYourManager() {
  const [manager, setManager] = React.useState<ManagerId | null>(
    readChosenManager
  )
  const picked = manager === null ? null : managerToOpen(manager)
  return (
    <div className="flex flex-col gap-2">
      <NativeSelect
        aria-label="Your password manager"
        value={manager ?? ""}
        className="w-full max-w-sm [&_select]:min-h-11"
        onChange={(event) => {
          const next = asManager(event.target.value)
          if (next === null) return
          setManager(next)
          chooseManager(next)
        }}
      >
        <NativeSelectOption value="" disabled>
          Pick yours
        </NativeSelectOption>
        {MANAGER_IDS.map((id) => (
          <NativeSelectOption key={id} value={id}>
            {managerToOpen(id).name}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {picked === null ? null : picked.href === undefined ? (
        <p role="status" className="text-sm text-muted-foreground">
          {picked.how}
        </p>
      ) : (
        <a
          href={picked.href}
          target="_blank"
          rel="noopener noreferrer"
          className={buttonVariants({
            variant: "outline",
            className: "min-h-11 self-start",
          })}
        >
          Open {picked.name}
          <ExternalLink aria-hidden />
        </a>
      )}
    </div>
  )
}

function Step({
  n,
  title,
  tip,
  children,
}: {
  n: number
  title: string
  tip?: { label: string; text: string }
  children?: React.ReactNode
}) {
  return (
    <li className="flex gap-3 py-3">
      <span
        aria-hidden
        className="flex size-6 shrink-0 items-center justify-center rounded-full border text-sm"
      >
        {n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-center gap-2 font-medium">
          {title}
          {tip === undefined ? null : (
            <InfoTip label={tip.label}>{tip.text}</InfoTip>
          )}
        </div>
        {children}
      </div>
    </li>
  )
}

const ACT_LABEL: Readonly<Record<PasswordTidyAct, string>> = {
  archive: "Archive it",
  trash: "Move it to trash",
}

type Tidy =
  | { step: "offered"; note: string | null }
  | { step: "asking" }
  | { step: "waits"; act: PasswordTidyAct; intentId: string }

/** The old password goes too: archive or trash the mail, or where to take it out. */
function TidyUp({
  id,
  item,
  cameUp,
}: {
  id: string
  item: PasswordItem
  /** It took the place of the button just pressed. */
  cameUp: boolean
}) {
  const open = useOpenThing()
  const pressable = useSecondPressOver(id, cameUp)
  const [tidy, setTidy] = React.useState<Tidy>({ step: "offered", note: null })
  const { what, cleanUp, stays } = sourceWords(item.source)

  const ask = async (act: PasswordTidyAct) => {
    setTidy({ step: "asking" })
    const answer = await proposeTidy(id, act)
    if (!answer.ok) {
      if (answer.reason === "unauthenticated") return goToUnlock()
      return setTidy({
        step: "offered",
        note: refusalText(answer.reason, "moved"),
      })
    }
    const { intentId } = answer.value
    setTidy({ step: "waits", act, intentId })
    open("waiting", { intent: intentId })
  }

  if (tidy.step === "waits")
    return (
      <ThingRow
        mark={<Dot mark="waits" />}
        title={
          tidy.act === "archive"
            ? `Approve archiving the ${what}`
            : `Approve moving the ${what} to trash`
        }
      >
        <Button
          variant="outline"
          className="min-h-11"
          onClick={() => open("waiting", { intent: tidy.intentId })}
        >
          Open
        </Button>
      </ThingRow>
    )
  if (item.acts.length === 0)
    return (
      <p className="text-sm">
        Clear the old password out of the {what} too: {cleanUp}
      </p>
    )
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm">
        Clear the old {what} away too. You approve the move before it happens.
        {stays === undefined ? null : ` ${stays}`}
      </p>
      <div className="flex flex-wrap gap-2">
        {item.acts.map((act) => (
          <Button
            key={act}
            variant="outline"
            className="min-h-11"
            disabled={!pressable || tidy.step === "asking"}
            onClick={() => void ask(act)}
          >
            {ACT_LABEL[act]}
          </Button>
        ))}
      </div>
      {tidy.step === "offered" && tidy.note !== null ? (
        <Note alert>{tidy.note}</Note>
      ) : null}
    </div>
  )
}

function MoveSteps({
  id,
  item,
  saving,
  onSaving,
  onDone,
}: {
  id: string
  item: PasswordItem
  saving: boolean
  onSaving: (saving: boolean) => void
  onDone: () => void
}) {
  const [failed, setFailed] = React.useState<Refusal | null>(null)
  const { what } = sourceWords(item.source)

  const changed = async () => {
    onSaving(true)
    const answer = await putPasswordAway(id)
    if (answer.ok) return onDone()
    if (answer.reason === "unauthenticated") return goToUnlock()
    onSaving(false)
    setFailed(answer.reason)
  }

  return (
    <ol className="flex flex-col divide-y">
      <Step
        n={1}
        title="Open your password manager"
        tip={{
          label: "Which password manager",
          text: "Any will do, the one built into your browser too. eido favors none, and never sees what is in it.",
        }}
      >
        <OpenYourManager />
      </Step>
      <Step
        n={2}
        title="Change the password on its site"
        tip={{
          label: "Why there is no link to the site",
          text: `Go there yourself, not from the ${what}: a message with a password in it can be a trap, so eido never links to a site it names.`,
        }}
      >
        <p className="text-sm text-muted-foreground">
          Let your manager make the new one and save it.
        </p>
      </Step>
      <Step n={3} title="Tell eido it is done">
        <Button
          className="min-h-11 self-start"
          disabled={saving}
          onClick={() => void changed()}
        >
          I changed it
        </Button>
        {failed === null ? null : (
          <Note alert>{refusalText(failed, "saved")}</Note>
        )}
      </Step>
    </ol>
  )
}

function Loading() {
  return (
    <div className="flex flex-col gap-3">
      <p role="status" className="sr-only">
        Loading…
      </p>
      <Skeleton className="h-12 w-full" />
      <Skeleton className="h-24 w-full" />
    </div>
  )
}

type Load =
  | { status: "loading" }
  | { status: "ready"; item: PasswordItem; open: boolean }
  | { status: "gone" }
  | { status: "error" }

/**
 * Hands the owner to their password manager for one password someone wrote down. It says where the
 * password is and never what it is, and it links to no site the message names.
 */
export function MovePassword({ id }: { id: string }) {
  const [load, setLoad] = React.useState<Load>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  const [saving, setSaving] = React.useState(false)
  /** The button that had the focus is gone, so the line that says it worked takes it. */
  const done = React.useRef<HTMLParagraphElement>(null)
  const pressed = React.useRef(false)
  const isOpen = load.status === "ready" && load.open
  // Also when it was put away elsewhere: the clean-up then comes up where the steps were.
  const still = useStillFirst(
    load.status === "ready" ? String(load.open) : undefined
  )
  React.useEffect(() => {
    if (isOpen || !pressed.current) return
    pressed.current = false
    done.current?.focus()
  }, [isOpen])
  React.useEffect(() => {
    // A read from before the answer would bring the steps back.
    if (saving) return
    const controller = new AbortController()
    void loadPasswordItem(id, controller.signal).then((answer) => {
      if (controller.signal.aborted) return
      if (!answer.ok) {
        if (answer.reason === "unauthenticated") return goToUnlock()
        return setLoad(
          keepShown<Load>({
            status: answer.reason === "not_found" ? "gone" : "error",
          })
        )
      }
      const item = answer.value.items[0]
      setLoad(
        item === undefined
          ? { status: "gone" }
          : { status: "ready", item, open: answer.value.count > 0 }
      )
    })
    return () => controller.abort()
  }, [id, attempt, saving])
  const again = () => setAttempt((n) => n + 1)
  useRefreshOnReturn(again, {
    paused: load.status === "loading" || saving,
  })

  if (load.status === "loading") return <Loading />
  if (load.status === "gone")
    return (
      <p className="text-sm">
        eido finds no password in this item now. There is nothing to move.
      </p>
    )
  if (load.status === "error")
    return <ReadProblem text="This could not be read." onRetry={again} />
  const { item, open } = load
  return (
    <div className="flex flex-col gap-3">
      <ItemRow item={item} open={open}>
        <Link
          href={thingHref("document", { id: item.documentId })}
          aria-label={`See ${itemTitle(item)}`}
          className={buttonVariants({
            variant: "ghost",
            className: "min-h-11",
          })}
        >
          See it
        </Link>
      </ItemRow>
      {open ? (
        <MoveSteps
          id={id}
          item={item}
          saving={saving}
          onSaving={setSaving}
          onDone={() => {
            pressed.current = true
            setLoad({ ...load, open: false })
            setSaving(false)
          }}
        />
      ) : (
        <>
          <p ref={done} tabIndex={-1} className="text-sm outline-none">
            Done. eido will not raise this one again.
          </p>
          <TidyUp id={id} item={item} cameUp={!still} />
        </>
      )}
    </div>
  )
}

/** Every password eido found written down, and the manager to move them to. */
export function PasswordsFound() {
  const { notice, unread, retry, failed, busy, onAnswer } = usePasswordNotice()
  const hidden = notice === null ? 0 : notice.count - notice.items.length
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2 text-sm font-medium">
          Keep every password in a password manager
          <InfoTip label="Why a password manager">
            It makes a strong password for each site, keeps them encrypted and
            fills them in only where they belong.
          </InfoTip>
        </div>
        <OpenYourManager />
      </div>
      {notice === null ? (
        unread ? (
          <ReadProblem
            text="What eido found could not be read."
            onRetry={retry}
          />
        ) : (
          <Loading />
        )
      ) : notice.off ? (
        <RemindersOff failed={failed} busy={busy} onAnswer={onAnswer} />
      ) : notice.count === 0 ? (
        <Rest>No written-down password waits for you</Rest>
      ) : (
        <>
          <ThingRows>
            {notice.items.map((item) => (
              <li key={item.documentId}>
                <ItemRow item={item} open>
                  <Link
                    href={thingHref("passwords", { id: item.documentId })}
                    aria-label={`Move the password in ${itemTitle(item)}`}
                    className={buttonVariants({
                      variant: "outline",
                      className: "min-h-11",
                    })}
                  >
                    Move it
                  </Link>
                </ItemRow>
              </li>
            ))}
          </ThingRows>
          {hidden > 0 ? (
            <p className="text-sm text-muted-foreground">{`and ${String(hidden)} more`}</p>
          ) : null}
        </>
      )}
    </div>
  )
}
