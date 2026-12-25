"use client"

import * as React from "react"

import { accessOffers, type GateAccessView } from "@eido/schemas"
import { SignInLink, type BarNotice } from "@/components/access/access-bar"
import { AccessEditor, savedNotice } from "@/components/access/access-editor"
import { AccessReview } from "@/components/access/access-review"
import { ReadProblem } from "@/components/day-section"
import { PasswordRemindersOff } from "@/components/password-notice"
import { UNREACHABLE } from "@/components/settings-parts"
import { AccessEditorSkeleton } from "@/components/skeletons"
import { useOpenThing } from "@/components/things/context"
import { ProblemLine } from "@/components/trace-lines"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { useWorkChanged } from "@/hooks/use-work-changed"
import {
  countDrops,
  declineSuggestion,
  loadAccess,
  saveAccess,
  tryAccess,
  type AccessLoad,
} from "@/lib/access/api"
import { partiesOf, partsOf, type AccessPair } from "@/lib/access/draft"

type Load = AccessLoad | { status: "loading" }

/** The rule a link names, when these rules have it. */
function startAt(
  { rules }: GateAccessView,
  { thing, party }: Readonly<Record<string, string>>
): AccessPair | undefined {
  if (thing === undefined || partsOf(rules, thing) === undefined)
    return undefined
  const known = partiesOf(rules).find((one) => one.id === (party ?? "claude"))
  return known === undefined ? undefined : { thing, party: known.id }
}

/**
 * Who gets what, on its own: a card in the chat, or full size on its page. `params.review` "1"
 * opens the list of what the newest defaults would open; `params.thing` and `params.party` open
 * the editor on one rule, also while new defaults wait. It says no title, because what holds it does.
 */
export default function AccessCard({
  params,
  size,
}: {
  params: Readonly<Record<string, string>>
  size: "card" | "full"
}) {
  const open = useOpenThing()
  const [load, setLoad] = React.useState<Load>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  /** Whether the owner went to the list or left it. Until then the link decides. */
  const [listed, setListed] = React.useState<boolean>()
  /** What the owner's answer to the list came to, said over the rules. */
  const [answered, setAnswered] = React.useState<BarNotice>()
  /** Counts the changes sent, so that a read from before one is not taken for what is in force. */
  const sent = React.useRef(0)
  React.useEffect(() => {
    const controller = new AbortController()
    const before = sent.current
    loadAccess(controller.signal).then(
      (next) => {
        if (sent.current !== before) return
        // A read that fails behind the rules leaves them, and any draft over them, on screen.
        setLoad((current) =>
          current.status === "ready" && next.status !== "ready" ? current : next
        )
      },
      () => {
        // Aborted on unmount; nothing to show.
      }
    )
    return () => controller.abort()
  }, [attempt])
  const readAgain = () => setAttempt((n) => n + 1)
  useRefreshOnReturn(readAgain)
  const changed = useSettingsChanged(readAgain)
  // Closing access lets go of what waited under it.
  const workChanged = useWorkChanged()

  const save: typeof saveAccess = async (value, strength) => {
    sent.current += 1
    const outcome = await saveAccess(value, strength)
    sent.current += 1
    if (outcome.status === "saved") {
      changed()
      workChanged()
    }
    return outcome
  }

  switch (load.status) {
    case "loading":
      return (
        <>
          <p role="status" className="sr-only">
            Loading who gets what…
          </p>
          <AccessEditorSkeleton compact={size === "card"} />
        </>
      )
    case "expired":
      return (
        <div className="flex flex-wrap items-center gap-x-3 px-4 py-3">
          <ProblemLine>Your session ended.</ProblemLine>
          <SignInLink />
        </div>
      )
    case "ready": {
      const { view } = load
      const adopt = (next: GateAccessView) =>
        setLoad({ status: "ready", view: next })
      const asked = params["review"] === "1"
      const start = startAt(view, params)
      // Who came for a rule sees that rule first; the way to the new defaults stands after it.
      const due =
        (listed ?? (asked || start === undefined)) &&
        view.verified &&
        (asked || view.review)
      if (
        due &&
        accessOffers(
          view.rules,
          view.chosen,
          partiesOf(view.rules).map((party) => party.id)
        ).length > 0
      )
        return (
          <AccessReview
            view={view}
            onSave={save}
            onDone={(next, what) => {
              adopt(next)
              setAnswered(
                what === "open"
                  ? savedNotice("passkey")
                  : { role: "status", text: "Kept as it was." }
              )
              setListed(false)
            }}
            onStale={adopt}
            onSkip={() => setListed(false)}
          />
        )
      return (
        <div className="flex flex-col">
          {due && asked ? (
            <p role="status" className="px-4 py-3 text-sm">
              Nothing new to open.
            </p>
          ) : null}
          <AccessEditor
            view={view}
            size={size}
            onOpenFull={() => open("access", params, { full: true })}
            {...(start === undefined ? {} : { start })}
            {...(answered === undefined ? {} : { notice: answered })}
            {...(view.review && view.verified && !due
              ? {
                  onReview: () => {
                    setAnswered(undefined)
                    setListed(true)
                  },
                }
              : {})}
            onSave={save}
            onDecline={declineSuggestion}
            onTry={tryAccess}
            onDrops={countDrops}
          />
          {size === "full" ? (
            <div className="px-4 empty:hidden">
              <PasswordRemindersOff />
            </div>
          ) : null}
        </div>
      )
    }
    case "older":
      return (
        <p role="alert" className="px-4 py-3 text-sm">
          eido on your Mac is out of date. Update it to set who gets what.
        </p>
      )
    default:
      return (
        <div className="px-4 pt-1 pb-4">
          <ReadProblem
            text={
              load.status === "unreachable"
                ? UNREACHABLE
                : "The rules could not be read."
            }
            onRetry={() => {
              setLoad({ status: "loading" })
              setAttempt((n) => n + 1)
            }}
          />
        </div>
      )
  }
}
