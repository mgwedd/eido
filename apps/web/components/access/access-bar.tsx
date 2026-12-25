"use client"

import * as React from "react"
import Link from "next/link"
import { ArrowRight } from "lucide-react"

import type { AccessConfirm } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { GroupRows, Holdings } from "@/components/access/access-holdings"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { Exact } from "@/components/exact"
import type { AccessSave } from "@/lib/access/api"
import {
  ARROW,
  ARROW_ALOUD,
  BAR_ROWS,
  leavesMac,
  type ChangeRow,
} from "@/lib/access/changes"
import type { GroupChange } from "@/lib/access/holdings"
import { expiredUnlockUrl } from "@/lib/auth/unlock"

export type BarNotice = {
  role: "status" | "alert"
  text: string
  /** The session ended: what is on screen stays until the owner signs in again. */
  signIn?: true
  /** The one next step there is. */
  action?: { label: string; run: () => unknown }
}

/**
 * What to say once saving came to something other than new rules in force. `settle` takes what a
 * later look at the rules came to, when no answer said it.
 */
export function noticeOf(
  outcome: Exclude<AccessSave, { status: "saved" }>,
  settle: (outcome: AccessSave) => void
): BarNotice {
  switch (outcome.status) {
    case "stale":
      return {
        role: "alert",
        text: "The rules changed somewhere else. This is what your change does to them now.",
      }
    case "opens":
      return {
        role: "alert",
        text: "This opens something after all, so it needs your passkey. Nothing changed.",
      }
    case "refused":
      return {
        role: "alert",
        text: "Your passkey wasn’t accepted. Nothing changed.",
      }
    case "cancelled":
      return { role: "status", text: "Cancelled. Nothing changed." }
    case "expired":
      return {
        role: "alert",
        text: "Your session ended. Nothing changed.",
        signIn: true,
      }
    case "unknown":
      return {
        role: "alert",
        text: "No answer from your Mac. This may or may not be in force.",
        action: {
          label: "Check",
          run: async () => settle(await outcome.check()),
        },
      }
    case "failed":
      return { role: "alert", text: outcome.message }
  }
}

/** Where the owner signs in again and comes back to this page. */
export function SignInLink() {
  return (
    <Link
      href={expiredUnlockUrl(window.location.pathname + window.location.search)}
      className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
    >
      Sign in
    </Link>
  )
}

/** What a press came to. The button may be gone, so focus moves here with each new one. */
export function SaveNotice({ notice }: { notice: BarNotice | null }) {
  const text = React.useRef<HTMLParagraphElement>(null)
  React.useEffect(() => {
    if (notice !== null) text.current?.focus()
  }, [notice])
  if (notice === null) return null
  const { role, action, signIn } = notice
  return (
    <div className="flex flex-wrap items-center gap-x-3 text-sm">
      <p
        ref={text}
        role={role}
        tabIndex={-1}
        className={cn(
          "outline-none",
          role === "alert" ? "text-destructive" : "text-foreground"
        )}
      >
        {notice.text}
      </p>
      {signIn === true ? <SignInLink /> : null}
      {action === undefined ? null : (
        <Button
          variant="outline"
          size="sm"
          className="min-h-11"
          onClick={() => void action.run()}
        >
          {action.label}
        </Button>
      )}
    </div>
  )
}

/** What a change does: "nothing → a short summary", read aloud as "nothing to a short summary". */
export function ArrowText({ text }: { text: string }) {
  return text.split(ARROW).map((part, index) => (
    <React.Fragment key={index}>
      {index === 0 ? null : (
        <>
          <ArrowRight
            aria-hidden
            className="mx-1 inline size-3.5 align-[-0.125em]"
          />
          <span className="sr-only">{ARROW_ALOUD}</span>
        </>
      )}
      {part}
    </React.Fragment>
  ))
}

/** The rules a change shows on, each with what it does there. */
export function ChangeRows({ rows }: { rows: readonly ChangeRow[] }) {
  return (
    <ul className="flex flex-col gap-1">
      {rows.map(({ pair, name, text, holdings }, index) => (
        <li key={`${pair.party} ${pair.thing} ${String(index)}`}>
          <span className="font-medium">
            <Exact>{name}</Exact>:
          </span>{" "}
          <ArrowText text={text} />
          <Holdings holdings={holdings} />
        </li>
      ))}
    </ul>
  )
}

/** "Email, Texts, Money and 2 more". */
export function shortList(names: readonly string[]): string {
  const more = names.length - BAR_ROWS
  return more <= 0
    ? names.join(", ")
    : `${names.slice(0, BAR_ROWS).join(", ")} and ${String(more)} more`
}

/** What a draft does, as the bar and the list show it. */
export type DraftWords = {
  /** "Balanced → Open". */
  dial?: string
  opens: readonly ChangeRow[]
  closes: readonly ChangeRow[]
  /** People, senders and topics that are not as they were last signed. */
  groups: readonly GroupChange[]
  /** Rules in force that it takes out. */
  gone: readonly string[]
  /** How many waiting changes it drops. */
  drops: number
  /** Who off the Mac it lets have more. */
  outside?: string
  /** What the owner had switched off and the signature switches on again. */
  off?: string
}

/** A person or topic that is new, with no rule that makes a difference, changes nothing yet. */
export const isFeltByNobody = ({
  opens,
  closes,
  groups,
  gone,
}: DraftWords): boolean =>
  opens.length === 0 &&
  closes.length === 0 &&
  gone.length === 0 &&
  groups.every((group) => group.what === "New")

export const dropsWords = (drops: number): string =>
  drops === 1
    ? "1 change waiting for you will be dropped."
    : `${String(drops)} changes waiting for you will be dropped.`

/** Whether there is more than the bar has room for, so the one list holds the button. */
const needsList = ({
  opens,
  groups,
}: Pick<DraftWords, "opens" | "groups">): boolean =>
  opens.length > BAR_ROWS || groups.length > BAR_ROWS

/** What is between the rows and the button: who changes, what else goes, and what cannot be taken back. */
export function AfterRows({ words }: { words: DraftWords }) {
  const { closes, gone, groups, drops, outside, off, opens } = words
  return (
    <>
      <GroupRows changes={groups} />
      {opens.length > 0 && closes.length > 0 ? (
        <p>Less: {shortList(closes.map((row) => row.name))}.</p>
      ) : null}
      {gone.length > 0 ? <p>Removes your rule for {shortList(gone)}.</p> : null}
      {drops > 0 ? <p>{dropsWords(drops)}</p> : null}
      {off === undefined ? null : <p>{off}</p>}
      {outside === undefined ? null : <p>{leavesMac(outside)}</p>}
    </>
  )
}

/**
 * What saving the draft does, and the one button that does it. It names the passkey exactly when
 * the change opens something, and then lists all of it; with more than a few, the list does.
 */
export function AccessBar({
  words,
  strength,
  action,
  busy,
  notice,
  onSave,
  onList,
  onDiscard,
}: {
  /** Absent when there is nothing to save; then only a notice shows. */
  words?: DraftWords
  strength: AccessConfirm
  action: string
  busy: boolean
  notice: BarNotice | null
  onSave: () => Promise<void>
  /** Opens the list of everything it opens. */
  onList: () => void
  /** Absent when the draft is what is in force already. */
  onDiscard?: () => void
}) {
  if (words === undefined && notice === null) return null
  const listed = words !== undefined && needsList(words)
  return (
    <div
      role="group"
      aria-label="Changes"
      className={cn(
        "sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 border-t-2 bg-card px-4 py-3 @2xl/access:px-6",
        words !== undefined && "border-dashed border-wait"
      )}
    >
      <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1 text-sm">
        {words === undefined ? null : (
          <BarWords words={words} listed={listed} />
        )}
        <SaveNotice notice={notice} />
      </div>
      {words === undefined ? null : (
        <div className="flex flex-wrap gap-2">
          {onDiscard === undefined ? null : (
            <Button
              variant="outline"
              className="min-h-11"
              disabled={busy}
              onClick={onDiscard}
            >
              Cancel
            </Button>
          )}
          {listed ? (
            <Button data-next className="min-h-11" onClick={onList}>
              See all {words.opens.length || words.groups.length}
            </Button>
          ) : (
            <ConfirmButton
              data-next
              strength={strength}
              action={action}
              busy={busy}
              className="min-h-11"
              onConfirm={onSave}
            />
          )}
        </div>
      )}
    </div>
  )
}

function BarWords({ words, listed }: { words: DraftWords; listed: boolean }) {
  const { dial, opens, closes, groups } = words
  const rows = opens.length > 0 ? opens : closes
  return (
    <>
      {dial === undefined ? null : (
        <p className="font-medium">
          <ArrowText text={dial} />
        </p>
      )}
      {listed ? (
        <p>
          {opens.length > 0
            ? `This opens ${String(opens.length)} things.`
            : `This changes ${String(groups.length)} people and topics.`}
        </p>
      ) : (
        <>
          <ChangeRows rows={rows.slice(0, BAR_ROWS)} />
          {rows.length > BAR_ROWS ? (
            <p>
              Less: {shortList(rows.slice(BAR_ROWS).map((row) => row.name))}.
            </p>
          ) : null}
          {isFeltByNobody(words) ? <p>Nothing changes for anyone.</p> : null}
          <AfterRows words={words} />
        </>
      )}
    </>
  )
}
