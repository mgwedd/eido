"use client"

import * as React from "react"
import Link from "next/link"
import { ArrowRight } from "lucide-react"

import type { AccessConfirm } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { GroupRows, Holdings } from "@/components/access/access-holdings"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { ReadProblem } from "@/components/day-section"
import { Exact } from "@/components/exact"
import { ProblemLine } from "@/components/trace-lines"
import type { SwitchesOn } from "@/hooks/use-switched-on"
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

/** The rules in force are not the ones the draft was made over. */
export const STALE_NOTICE: BarNotice = {
  role: "alert",
  text: "The rules changed somewhere else. This is what your change does to them now.",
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
      return STALE_NOTICE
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
  const text = React.useRef<HTMLSpanElement>(null)
  React.useEffect(() => {
    if (notice !== null) text.current?.focus()
  }, [notice])
  if (notice === null) return null
  const { role, action, signIn } = notice
  return (
    <div className="flex flex-wrap items-center gap-x-3 text-sm">
      {role === "alert" ? (
        <ProblemLine ref={text} tabIndex={-1} className="outline-none">
          {notice.text}
        </ProblemLine>
      ) : (
        <span ref={text} role={role} tabIndex={-1} className="outline-none">
          <ArrowText text={notice.text} />
        </span>
      )}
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

/** What a change shows on, a rule or a setting, each with what it does there. */
export function ChangeRows({
  rows,
}: {
  rows: readonly (Pick<ChangeRow, "name" | "text"> &
    Partial<Pick<ChangeRow, "holdings">>)[]
}) {
  return (
    <ul className="flex flex-col gap-1">
      {rows.map(({ name, text, holdings }, index) => (
        <li key={`${name} ${String(index)}`}>
          <span className="font-medium">
            <Exact>{name}</Exact>:
          </span>{" "}
          <ArrowText text={text} />
          {holdings === undefined ? null : <Holdings holdings={holdings} />}
        </li>
      ))}
    </ul>
  )
}

/** "Email, Texts, Money and 2 more". `last` goes before the last one when it names them all. */
export function shortList(names: readonly string[], last = ", "): string {
  const more = names.length - BAR_ROWS
  if (more > 0)
    return `${names.slice(0, BAR_ROWS).join(", ")} and ${String(more)} more`
  return [names.slice(0, -1).join(", "), names.at(-1)]
    .filter((part) => part !== "")
    .join(last)
}

export const NOTHING_CHANGES = "Nothing changes for anyone."

/** What a draft does, as the bar and the list show it. */
export type DraftWords = {
  /** "Balanced → Open". */
  dial?: string
  opens: readonly ChangeRow[]
  /** What it closes. */
  closes: readonly ChangeRow[]
  /** People, senders and topics that are not as they were last signed. */
  groups: readonly GroupChange[]
  /** Rules in force that it takes out. */
  gone: readonly string[]
  /** How many waiting changes it drops. */
  drops: number
  /** Who off the Mac it lets have more. */
  outside?: string
}

/** "Removes your rules: Garden, Email." */
export const goneWords = (gone: readonly string[]): string =>
  `Removes your ${gone.length === 1 ? "rule" : "rules"}: ${shortList(gone)}.`

/** What closes beside the rows, by name only. */
const AlsoLess = ({ rows }: { rows: readonly ChangeRow[] }) => (
  <p>Also less: {shortList(rows.map((row) => row.short))}.</p>
)

/**
 * Whether a draft makes no difference yet, as with a person or topic that is new and has no rule.
 * While the gate has not said what a signature switches on, nobody can say.
 */
export const isFeltByNobody = (
  { opens, closes, groups, gone }: DraftWords,
  switches: SwitchesOn
): boolean =>
  opens.length === 0 &&
  closes.length === 0 &&
  gone.length === 0 &&
  groups.every((group) => group.what === "New") &&
  switches.state === "known" &&
  switchedOnWords(switches.tools) === undefined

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

/** "Switches on what you had off: writing email." Undefined when nothing was. */
export const switchedOnWords = (
  tools: readonly string[] | "any"
): string | undefined =>
  tools === "any"
    ? "Switches on anything you had off."
    : tools.length === 0
      ? undefined
      : `Switches on what you had off: ${tools.join(", ")}.`

/**
 * What the owner had switched off and the signature switches on again. Until the gate has said so,
 * this says why the button waits.
 */
export function SwitchesOnLine({ switches }: { switches: SwitchesOn }) {
  switch (switches.state) {
    case "known": {
      const words = switchedOnWords(switches.tools)
      return words === undefined ? null : <p>{words}</p>
    }
    case "asking":
      return (
        <p className="text-muted-foreground">Checking what this switches on…</p>
      )
    case "expired":
      return (
        <div className="flex flex-wrap items-center gap-x-3">
          <ProblemLine>Your session ended.</ProblemLine>
          <SignInLink />
        </div>
      )
    case "failed":
      return (
        <div data-next>
          <ReadProblem
            text="Couldn’t check what this switches on."
            onRetry={switches.retry}
          />
        </div>
      )
  }
}

/** What is between the rows and the button: who changes, what else goes, and what cannot be taken back. */
export function AfterRows({
  words,
  switches,
}: {
  words: DraftWords
  switches: SwitchesOn
}) {
  const { closes, gone, groups, drops, outside, opens } = words
  return (
    <>
      <GroupRows changes={groups} />
      {opens.length > 0 && closes.length > 0 ? (
        <AlsoLess rows={closes} />
      ) : null}
      {gone.length > 0 ? <p>{goneWords(gone)}</p> : null}
      {drops > 0 ? <p>{dropsWords(drops)}</p> : null}
      <SwitchesOnLine switches={switches} />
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
  switches,
  strength,
  action,
  busy,
  held,
  notice,
  onSave,
  onList,
  onDiscard,
}: {
  /** Absent when there is nothing to save; then only a notice shows. */
  words?: DraftWords
  switches: SwitchesOn
  strength: AccessConfirm
  action: string
  busy: boolean
  /** The words are not yet all there is to say of the draft, so nothing can be confirmed. */
  held: boolean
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
          <BarWords words={words} switches={switches} listed={listed} />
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
              disabled={held}
              className="min-h-11"
              onConfirm={onSave}
            />
          )}
        </div>
      )}
    </div>
  )
}

function BarWords({
  words,
  switches,
  listed,
}: {
  words: DraftWords
  switches: SwitchesOn
  listed: boolean
}) {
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
            <AlsoLess rows={rows.slice(BAR_ROWS)} />
          ) : null}
          {isFeltByNobody(words, switches) ? <p>{NOTHING_CHANGES}</p> : null}
          <AfterRows words={words} switches={switches} />
        </>
      )}
    </>
  )
}
