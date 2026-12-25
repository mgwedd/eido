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
import {
  repliesLess,
  repliesWords,
  type RepliesMost,
} from "@/lib/queue/email-replies"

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
}: {
  party: string
  value: EmailRepliesChoice
  /** The owner set it to something else than the assistant asked for. */
  changed: boolean
  most: RepliesMost
  disabled: boolean
  onChange: (value: EmailRepliesChoice) => void
}) {
  const id = React.useId()
  const { see, hide } = value
  const less = repliesLess(party, value, most)
  return (
    <section
      aria-labelledby={`${id}-title`}
      // A drag along the scale is no swipe of the card.
      onPointerDown={(event) => event.stopPropagation()}
      className="flex flex-col gap-1 rounded-lg border p-3 text-sm"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h3 id={`${id}-title`} className="text-muted-foreground">
          Replies
        </h3>
        <span
          className={cn(
            "text-right font-medium",
            changed && "text-confirm-foreground"
          )}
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
          <span id={`${id}-hides`}>Hides</span>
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
      <p id={`${id}-says`}>{repliesWords(party, value)}</p>
      {less === undefined ? null : (
        <p role="status" className="text-xs text-status-warn">
          {less}
        </p>
      )}
    </section>
  )
}
