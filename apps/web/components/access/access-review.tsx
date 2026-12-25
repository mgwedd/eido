"use client"

import * as React from "react"

import {
  accessOffers,
  hideInWords,
  takeOffers,
  type AccessConfirm,
  type GateAccessValue,
  type GateAccessView,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Checkbox } from "@eido/ui/components/checkbox"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import {
  ArrowText,
  noticeOf,
  SaveNotice,
  type BarNotice,
} from "@/components/access/access-bar"
import { AccessCarried } from "@/components/access/access-carried"
import { useUnsavedWork } from "@/components/things/context"
import type { AccessSave } from "@/lib/access/api"
import { changesOf, partiesOf, saveStrength } from "@/lib/access/draft"
import { hiddenInAll, leavesMac, offerRow } from "@/lib/access/changes"
import { offWords } from "@/lib/access/extra"

/**
 * The one list of what eido's newest defaults would open (ADR 0023). Every line says only what
 * would be different from now, on the screen and never in a tooltip, because one passkey signs all
 * of them. What is left out stays as it is.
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
  /** The owner answered: these rules are in force, with something new or as they were. */
  onDone: (view: GateAccessView, what: "open" | "keep") => void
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
  useUnsavedWork(left.size > 0)
  const [busy, setBusy] = React.useState<"open" | "keep" | null>(null)
  const [notice, setNotice] = React.useState<BarNotice | null>(null)
  /** The gate wants the passkey even for keeping everything as it is. */
  const [signed, setSigned] = React.useState(false)
  const picked = offers.filter((offer) => !left.has(offer.id))
  const taken = (ids: readonly string[]) =>
    takeOffers(rules, chosen, parties, new Set(ids))
  const opened = taken(picked.map((offer) => offer.id))

  function settle(outcome: AccessSave, what: "open" | "keep") {
    setBusy(null)
    if (outcome.status === "saved") return onDone(outcome.view, what)
    if (outcome.status === "stale") onStale(outcome.view)
    if (outcome.status === "opens") setSigned(true)
    setNotice(noticeOf(outcome, (next) => settle(next, what)))
  }

  async function save(what: "open" | "keep") {
    setBusy(what)
    setNotice(null)
    const next = what === "open" ? opened : taken([])
    const strength = signed
      ? "passkey"
      : saveStrength(view, changesOf(rules, next))
    settle(await onSave({ rules: next, replaces: view.hash }, strength), what)
  }

  const hidden = hiddenInAll(picked)
  const off = offWords(view, opened)
  const names = partiesOf(rules)
    .filter((party) => offers.some((offer) => offer.party === party.id))
    .map((party) => party.name)
    .join(" and ")
  return (
    <section
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-3 px-4 py-4"
    >
      <h2 id={`${id}-title`} className="text-base font-semibold">
        Let {names} have this?
      </h2>
      {(
        [
          [true, "Gets nothing today"],
          [false, "Open today, gets more"],
        ] as const
      ).map(([closed, head]) => {
        const rows = offers
          .map((offer) => ({ id: offer.id, ...offerRow(offer) }))
          .filter((row) => row.closed === closed)
        return rows.length === 0 ? null : (
          <div key={head} className="flex flex-col">
            <h3
              id={`${id}-${String(closed)}`}
              className="text-sm text-muted-foreground"
            >
              {head}
            </h3>
            <ul
              aria-labelledby={`${id}-${String(closed)}`}
              className="flex flex-col"
            >
              {rows.map((row) => (
                <li key={row.id}>
                  <label className="flex min-h-11 cursor-pointer items-start gap-3 py-2.5 text-sm">
                    <Checkbox
                      className="mt-0.5"
                      checked={!left.has(row.id)}
                      disabled={busy !== null}
                      onCheckedChange={(on) => {
                        const next = new Set(left)
                        if (on) next.delete(row.id)
                        else next.add(row.id)
                        setLeft(next)
                      }}
                    />
                    <span className="min-w-0">
                      <span className="font-medium">{row.name}:</span>{" "}
                      <ArrowText text={row.text} />
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
        )
      })}
      {hidden.length === 0 ? null : (
        <p className="text-sm">Always hidden: {hideInWords(hidden)}.</p>
      )}
      <AccessCarried
        view={view}
        ends={
          signed
            ? "Either answer takes your passkey and ends this."
            : "Allowing any of this ends it."
        }
        onSave={onSave}
        onEnded={onStale}
        onStale={onStale}
      />
      {off === undefined ? null : <p className="text-sm">{off}</p>}
      <p className="text-sm">{leavesMac(names)}</p>
      <SaveNotice notice={notice} />
      <div className="flex flex-wrap gap-2">
        <ConfirmButton
          strength={
            signed ? "passkey" : saveStrength(view, changesOf(rules, opened))
          }
          action="Allow"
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
              ? "Allow nothing"
              : "Keep as is"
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
          See rules
        </Button>
      </div>
    </section>
  )
}
