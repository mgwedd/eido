"use client"

import * as React from "react"

import {
  accessOffers,
  type GateAccessValue,
  type GateAccessView,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  SignInLink,
  STALE_NOTICE,
  type BarNotice,
} from "@/components/access/access-bar"
import { AccessEditor, savedNotice } from "@/components/access/access-editor"
import { AccessReview } from "@/components/access/access-review"
import { PasswordRemindersOff } from "@/components/password-notice"
import { AccessEditorSkeleton } from "@/components/skeletons"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import type { AskSwitchedOn } from "@/hooks/use-switched-on"
import {
  countDrops,
  declineSuggestion,
  loadSwitchedOn,
  loadAccess,
  saveAccess,
  tryAccess,
  type AccessLoad,
} from "@/lib/access/api"
import { partiesOf, partsOf, type AccessPair } from "@/lib/access/draft"
import { keepAccessDraft, readAccessDraft } from "@/lib/access/kept-draft"
import { startDraft } from "@/lib/access/state"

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

/** What to say over the rules this tab kept unsaved. Undefined when they are what is in force. */
function unsavedNotice(
  view: GateAccessView,
  unsaved: GateAccessValue | undefined,
  asked: boolean
): BarNotice | undefined {
  if (
    unsaved === undefined ||
    startDraft(view, unsaved.rules).draft === view.rules
  )
    return undefined
  if (unsaved.replaces !== view.hash) return STALE_NOTICE
  return {
    role: "status",
    text: asked
      ? "You left this unsaved. Save or cancel it to see the new defaults."
      : "You left this unsaved.",
  }
}

/**
 * Who gets what, on its own: a card in the chat, or full size on its page. `params.review` "1"
 * opens the list of what the newest defaults would open; `params.thing` and `params.party` open
 * the editor on one rule. It says no title, because what holds it does.
 */
export default function AccessCard({
  params,
  size,
  onSaved,
}: {
  params: Readonly<Record<string, string>>
  size: "card" | "full"
  /** Called once a change took effect. */
  onSaved?: () => void
}) {
  const [load, setLoad] = React.useState<Load>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  const asked = params["review"] === "1"
  /** Whether a draft is kept: answering the list replaces all the rules, so the draft comes first. */
  const [unsaved, setUnsaved] = React.useState(
    () => readAccessDraft() !== undefined
  )
  /** Whether the list shows: what the link asked, until it is answered or put off. */
  const [listed, setListed] = React.useState(asked || !unsaved)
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
        setLoad((current) => {
          if (current.status !== "ready") return next
          if (next.status !== "ready") return current
          // The same rules stay the same object, so nothing is worked out or asked again for them.
          const same = next.view.hash === current.view.hash
          return same
            ? { ...next, view: { ...next.view, rules: current.view.rules } }
            : next
        })
      },
      () => {
        // Aborted on unmount; nothing to show.
      }
    )
    return () => controller.abort()
  }, [attempt])
  useRefreshOnReturn(() => setAttempt((n) => n + 1))

  const save: typeof saveAccess = async (value, strength) => {
    sent.current += 1
    const outcome = await saveAccess(value, strength)
    sent.current += 1
    if (outcome.status === "saved") onSaved?.()
    return outcome
  }

  /**
   * Nothing is signed until this has answered. When it does not, the rules may have changed since
   * they were read, so they are read again, and whoever asked asks about the new ones.
   */
  const askSwitchedOn: AskSwitchedOn = React.useCallback(async (value) => {
    const outcome = await loadSwitchedOn(value)
    if (outcome.status === "error") setAttempt((n) => n + 1)
    return outcome
  }, [])

  const onDraft = React.useCallback((value: GateAccessValue | undefined) => {
    keepAccessDraft(value)
    setUnsaved(value !== undefined)
  }, [])

  switch (load.status) {
    case "loading":
      return (
        <>
          <p role="status" className="sr-only">
            Loading who gets what…
          </p>
          <AccessEditorSkeleton />
        </>
      )
    case "expired":
      return (
        <div className="flex flex-wrap items-center gap-x-3 px-4 py-3">
          <p role="alert" className="text-sm">
            Your session ended.
          </p>
          <SignInLink />
        </div>
      )
    case "ready": {
      const { view } = load
      const adopt = (next: GateAccessView) =>
        setLoad({ status: "ready", view: next })
      const due = listed && !unsaved && view.verified && (asked || view.review)
      const kept = readAccessDraft()
      const notice = answered ?? unsavedNotice(view, kept, asked)
      const start = startAt(view, params)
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
            onSwitchedOn={askSwitchedOn}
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
            {...(start === undefined ? {} : { start })}
            {...(notice === undefined ? {} : { notice })}
            {...(kept === undefined ? {} : { unsaved: kept.rules })}
            onDraft={onDraft}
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
            onSwitchedOn={askSwitchedOn}
          />
          <div className="px-4 empty:hidden">
            <PasswordRemindersOff />
          </div>
        </div>
      )
    }
    case "older":
      return (
        <p role="alert" className="px-4 py-3 text-sm">
          Eido on your Mac is older than this page. Update it to set who gets
          what.
        </p>
      )
    default:
      return (
        <div className="flex flex-col gap-3 px-4 py-3">
          <p role="alert" className="text-sm text-destructive">
            {load.status === "unreachable"
              ? "Eido on your Mac did not answer. Check that Tailscale is connected."
              : "Your rules could not be read."}
          </p>
          <Button
            variant="outline"
            className="min-h-11 self-start"
            onClick={() => {
              setLoad({ status: "loading" })
              setAttempt((n) => n + 1)
            }}
          >
            Retry
          </Button>
        </div>
      )
  }
}
