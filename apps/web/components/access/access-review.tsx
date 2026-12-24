"use client"

import * as React from "react"

import {
  accessOffers,
  takeOffers,
  type AccessConfirm,
  type GateAccessValue,
  type GateAccessView,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Checkbox } from "@eido/ui/components/checkbox"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import {
  noticeOf,
  SaveNotice,
  type BarNotice,
} from "@/components/access/access-bar"
import { AccessCarried } from "@/components/access/access-carried"
import type { AccessSave } from "@/lib/access/api"
import {
  changesOf,
  dialNameOf,
  partiesOf,
  saveStrength,
} from "@/lib/access/draft"
import { offerWords } from "@/lib/access/sentence"

/**
 * The one list of what eido's newest defaults would open (ADR 0023). Every line says what the
 * party would get and what it gets today, on the screen and never in a tooltip, because one
 * passkey signs all of them. What is left out stays as it is.
 */
export function AccessReview({
  view,
  onSave,
  onDone,
  onStale,
  onSkip,
}: {
  view: GateAccessView
  onSave: (
    value: GateAccessValue,
    strength: AccessConfirm
  ) => Promise<AccessSave>
  /** The owner answered: these rules are in force. */
  onDone: (view: GateAccessView) => void
  /** The rules changed somewhere else, so the list is made again from these. */
  onStale: (view: GateAccessView) => void
  /** Goes to the rules without answering. */
  onSkip: () => void
}) {
  const id = React.useId()
  const { rules, chosen } = view
  const parties = React.useMemo(
    () => partiesOf(rules).map((party) => party.id),
    [rules]
  )
  const offers = React.useMemo(
    () => accessOffers(rules, chosen, parties),
    [rules, chosen, parties]
  )
  const [left, setLeft] = React.useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = React.useState<"open" | "keep" | null>(null)
  const [notice, setNotice] = React.useState<BarNotice | null>(null)
  /** The gate wants the passkey even for keeping everything as it is. */
  const [signed, setSigned] = React.useState(false)
  const picked = offers.filter((offer) => !left.has(offer.id))
  const taken = (ids: readonly string[]) =>
    takeOffers(rules, chosen, parties, new Set(ids))
  const opened = taken(picked.map((offer) => offer.id))

  async function save(what: "open" | "keep") {
    setBusy(what)
    setNotice(null)
    const next = what === "open" ? opened : taken([])
    const strength = signed
      ? "passkey"
      : saveStrength(view, changesOf(rules, next))
    const outcome = await onSave({ rules: next, replaces: view.hash }, strength)
    setBusy(null)
    if (outcome.status === "saved") return onDone(outcome.view)
    if (outcome.status === "stale") onStale(outcome.view)
    if (outcome.status === "opens") setSigned(true)
    setNotice(noticeOf(outcome))
  }

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-3 px-4 py-4"
    >
      <h2 id={`${id}-title`} className="text-base font-semibold">
        {offers.length === 1
          ? "One new default would open this"
          : "The new defaults would open these"}
      </h2>
      <ul className="flex flex-col divide-y">
        {offers.map((offer) => {
          const { would, today } = offerWords(offer)
          return (
            <li key={offer.id}>
              <label className="flex min-h-11 cursor-pointer items-start gap-3 py-3 text-sm">
                <Checkbox
                  className="mt-0.5"
                  checked={!left.has(offer.id)}
                  disabled={busy !== null}
                  aria-describedby={`${id}-${offer.party}-${offer.area}`}
                  onCheckedChange={(on) => {
                    const next = new Set(left)
                    if (on) next.delete(offer.id)
                    else next.add(offer.id)
                    setLeft(next)
                  }}
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span>{would}</span>
                  <span
                    id={`${id}-${offer.party}-${offer.area}`}
                    className="text-muted-foreground"
                  >
                    {today}
                  </span>
                </span>
              </label>
            </li>
          )
        })}
      </ul>
      {opened.dial === rules.dial || picked.length === 0 ? null : (
        <p className="text-sm">
          The main dial goes from {dialNameOf(rules)} to {dialNameOf(opened)}.
        </p>
      )}
      <AccessCarried
        view={view}
        ends={
          signed
            ? "Either answer below takes your passkey and ends this. Then your to-do rule decides."
            : "This ends if you open any of these. Then your to-do rule decides. It goes on if you keep things as they are."
        }
        onSave={onSave}
        onEnded={onStale}
        onStale={onStale}
      />
      <SaveNotice notice={notice} />
      <div className="flex flex-wrap gap-2">
        <ConfirmButton
          strength={
            signed ? "passkey" : saveStrength(view, changesOf(rules, opened))
          }
          action={`Open ${String(picked.length)}`}
          className="min-h-11"
          busy={busy === "open"}
          disabled={busy !== null || picked.length === 0}
          onConfirm={() => save("open")}
        />
        <ConfirmButton
          strength={signed ? "passkey" : "tap"}
          // Rules signed with the passkey end what still runs from before, so not all is kept then.
          action={
            signed && (view.carried ?? []).length > 0
              ? "Open nothing"
              : "Keep things as they are"
          }
          variant="outline"
          className="min-h-11"
          busy={busy === "keep"}
          disabled={busy !== null}
          onConfirm={() => save("keep")}
        />
        <Button
          variant="ghost"
          className="min-h-11"
          disabled={busy !== null}
          onClick={onSkip}
        >
          See the rules first
        </Button>
      </div>
    </section>
  )
}
