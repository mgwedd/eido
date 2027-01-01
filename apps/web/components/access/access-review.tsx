"use client"

import * as React from "react"

import {
  accessOffers,
  hideInWords,
  takeOffers,
  type AccessConfirm,
  type AccessOffer,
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
  SwitchesOnLine,
  type BarNotice,
} from "@/components/access/access-bar"
import { GroupRows } from "@/components/access/access-holdings"
import { AccessCarried } from "@/components/access/access-carried"
import { useUnsavedWork } from "@/components/things/context"
import { useSwitchedOn, type AskSwitchedOn } from "@/hooks/use-switched-on"
import type { AccessSave } from "@/lib/access/api"
import { partiesOf, saveStrength } from "@/lib/access/draft"
import {
  hiddenInAll,
  leavesMac,
  offeredTo,
  offerRow,
} from "@/lib/access/changes"
import { signedGroupChanges } from "@/lib/access/holdings"

/** Nothing of the owner's is opened again unless they tick it themselves. */
const startsTicked = (offer: AccessOffer) => !offer.setsAside

/**
 * The one list of what eido's newest defaults would open (ADR 0023). Every line says only what
 * would be different from now, on the screen and never in a tooltip, because one passkey signs all
 * of them. What is left out stays as it is.
 */
export function AccessReview({
  view,
  onSave,
  onSwitchedOn,
  onDone,
  onStale,
  onSkip,
}: {
  view: GateAccessView
  onSave: (
    value: GateAccessValue,
    strength: AccessConfirm
  ) => Promise<AccessSave>
  /** What the owner had switched off and signing these rules switches on again. */
  onSwitchedOn: AskSwitchedOn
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
  // What the owner ticked or unticked themselves. The rest starts as `startsTicked` says.
  const [answers, setAnswers] = React.useState<ReadonlyMap<string, boolean>>(
    new Map()
  )
  const [busy, setBusy] = React.useState<"open" | "keep" | null>(null)
  const [notice, setNotice] = React.useState<BarNotice | null>(null)
  /**
   * The gate wants the passkey even for keeping everything as it is. One button then signs what is
   * ticked, which is nothing until the owner ticks something again.
   */
  const [signed, setSigned] = React.useState(false)
  const picked = React.useMemo(
    () =>
      offers.filter((offer) => answers.get(offer.id) ?? startsTicked(offer)),
    [offers, answers]
  )
  const ticked = new Set(picked.map((offer) => offer.id))
  const touched = offers.some(
    (offer) => ticked.has(offer.id) !== startsTicked(offer)
  )
  const opened = React.useMemo(
    () =>
      takeOffers(
        rules,
        chosen,
        parties,
        new Set(picked.map((offer) => offer.id))
      ),
    [rules, chosen, parties, picked]
  )
  const none = picked.length === 0
  // Once the gate wants the passkey, the list starts with nothing ticked.
  useUnsavedWork(signed ? !none : touched)
  const strength =
    signed || (!none && saveStrength(view, opened) === "passkey")
      ? "passkey"
      : "tap"
  const switches = useSwitchedOn(
    strength === "passkey" ? opened : undefined,
    view,
    onSwitchedOn
  )

  function settle(outcome: AccessSave, what: "open" | "keep") {
    setBusy(null)
    if (outcome.status === "saved") return onDone(outcome.view, what)
    if (outcome.status === "stale") onStale(outcome.view)
    if (outcome.status === "opens") {
      setSigned(true)
      setAnswers(new Map(offers.map((offer) => [offer.id, false])))
    }
    setNotice(noticeOf(outcome, (next) => settle(next, what)))
  }

  async function save(what: "open" | "keep") {
    setBusy(what)
    setNotice(null)
    const sent: GateAccessValue = {
      rules:
        what === "open"
          ? opened
          : takeOffers(rules, chosen, parties, new Set()),
      replaces: view.hash,
    }
    settle(await onSave(sent, what === "open" ? strength : "tap"), what)
  }

  const hidden = hiddenInAll(picked)
  const groups = signedGroupChanges(view, opened)
  const names = offeredTo(rules, offers)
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
                      checked={ticked.has(row.id)}
                      disabled={busy !== null}
                      onCheckedChange={(on) =>
                        setAnswers(new Map(answers).set(row.id, on === true))
                      }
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
        <p className="text-sm">
          Hidden in all of these: {hideInWords(hidden)}.
        </p>
      )}
      {groups.length === 0 ? null : (
        <div className="flex flex-col gap-1 text-sm">
          <p>Allowing any of this also signs these:</p>
          <GroupRows changes={groups} />
        </div>
      )}
      <AccessCarried
        view={view}
        ends={
          signed
            ? "After you sign, only your rules count."
            : "After you allow any of this, only your rules count."
        }
        onSave={onSave}
        onEnded={onStale}
        onStale={onStale}
      />
      <div className="text-sm empty:hidden">
        <SwitchesOnLine switches={switches} />
      </div>
      <p className="text-sm">{leavesMac(names)}</p>
      <SaveNotice notice={notice} />
      <div className="flex flex-wrap gap-2">
        <ConfirmButton
          data-next
          strength={strength}
          // Rules signed with the passkey end what still runs from before, so not all is kept then.
          action={
            !signed || !none
              ? "Allow"
              : (view.carried ?? []).length > 0
                ? "Allow nothing"
                : "Keep as is"
          }
          className="min-h-11"
          busy={busy === "open"}
          disabled={
            busy !== null || (none && !signed) || switches.state !== "known"
          }
          onConfirm={() => save("open")}
        />
        {signed ? null : (
          <ConfirmButton
            strength="tap"
            action="Keep as is"
            variant="outline"
            className="min-h-11"
            busy={busy === "keep"}
            disabled={busy !== null}
            onConfirm={() => save("keep")}
          />
        )}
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
