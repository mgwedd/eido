"use client"

import * as React from "react"

import {
  ACCESS_HIDES,
  HIDE_WORDS,
  seeWords,
  type EmailRepliesChoice,
} from "@eido/schemas"
import { Slider } from "@eido/ui/components/slider"
import { Toggle } from "@eido/ui/components/toggle"
import { cn } from "@eido/ui/lib/utils"
import { CHIP } from "@/components/access/access-controls"
import { InfoTip } from "@/components/info-tip"
import {
  repliesLess,
  repliesWords,
  type RepliesMost,
} from "@/lib/queue/email-replies"

type Choice = {
  party: string
  value: EmailRepliesChoice
  /** The most the owner's rules leave of any choice. */
  most: RepliesMost
}

/** What signing the email opens, in words: in view beside every button that signs it. */
export function RepliesSaid({
  party,
  value,
  most,
  id,
}: Choice & { id?: string }) {
  const less = repliesLess(party, value, most)
  return (
    <div data-slot="replies-said" className="flex flex-col gap-1 text-sm">
      <p id={id}>{repliesWords(party, value)}</p>
      {less === undefined ? null : (
        <p role="status" className="font-medium">
          {less}
        </p>
      )}
    </div>
  )
}

/**
 * How much of the replies to this email the assistant hears, on the card that is signed. It has the
 * scale, the kinds to hide and the words of the access rules, because it is one of them.
 */
export function RepliesChoice({
  party,
  value,
  changed,
  most,
  disabled,
  onChange,
}: Choice & {
  /** The owner set it to something else than the assistant asked for. */
  changed: boolean
  disabled: boolean
  onChange: (value: EmailRepliesChoice) => void
}) {
  const id = React.useId()
  const { see, hide } = value
  return (
    <section
      aria-labelledby={`${id}-title`}
      // A drag along the scale is no swipe of the card.
      onPointerDown={(event) => event.stopPropagation()}
      className="flex min-w-0 flex-col gap-1 rounded-xl border px-3.5 py-3 text-sm"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-1">
          <h4 id={`${id}-title`} className="text-muted-foreground">
            Replies
          </h4>
          <InfoTip label="Which replies these are">
            Only answers to this email, from the people it goes to. While they
            are heard, Who gets what lists it, with a Stop.
          </InfoTip>
        </div>
        <span
          className={cn("text-right font-medium", changed && "text-wait")}
          aria-hidden
        >
          {seeWords(see, "email")}
        </span>
      </div>
      <Slider
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-says`}
        valueText={seeWords(see, "email")}
        value={see}
        disabled={disabled}
        onValueChange={(next) => onChange({ ...value, see: next })}
      />
      {/* Where nothing gets through there is nothing to hide. */}
      {see === 0 ? null : (
        <div
          role="group"
          aria-labelledby={`${id}-hides`}
          className="flex flex-col gap-2 pb-2"
        >
          <span id={`${id}-hides`} className="text-muted-foreground">
            Hides
          </span>
          <div className="flex flex-wrap gap-1.5">
            {ACCESS_HIDES.map((kind) => (
              <Toggle
                key={kind}
                variant="outline"
                pressed={hide.includes(kind)}
                disabled={disabled}
                onPressedChange={(on) =>
                  onChange({
                    ...value,
                    hide: ACCESS_HIDES.filter((one) =>
                      one === kind ? on : hide.includes(one)
                    ),
                  })
                }
                className={CHIP}
              >
                {HIDE_WORDS[kind]}
              </Toggle>
            ))}
          </div>
        </div>
      )}
      <RepliesSaid id={`${id}-says`} party={party} value={value} most={most} />
    </section>
  )
}
