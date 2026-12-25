"use client"

import * as React from "react"
import { flushSync } from "react-dom"
import { Plus } from "lucide-react"

import { Button } from "@eido/ui/components/button"
import { InfoTip } from "@/components/info-tip"
import { TextField } from "@/components/routines/picker-parts"

export type Words = {
  label: string
  value: string
  maxLength: number
  long?: true
  onChange: (value: string) => void
}

/** The dates that can stand in the owner's words. The 5 and the 7 are theirs to change. */
const BLANKS = [
  { blank: "{date}", label: "Day it runs" },
  { blank: "{month}", label: "Month" },
  { blank: "{next month}", label: "Next month" },
  { blank: "{next 5}", label: "Next 5th" },
  { blank: "{date+7}", label: "7 days later" },
] as const
const DUE = { blank: "{due}", label: "Day it is due" } as const

/** The owner's own words, and the dates that can be put into them where they last wrote. */
export function WordsFields({
  fields,
  hasDue,
}: {
  fields: readonly Words[]
  /** Whether a bill starts it, which has a date it is due. */
  hasDue: boolean
}) {
  const boxes = React.useRef<
    ((HTMLInputElement & HTMLTextAreaElement) | null)[]
  >([])
  const last = React.useRef(fields.length - 1)
  const insert = (blank: string) => {
    const box = boxes.current[last.current]
    const field = fields[last.current]
    if (!box || field === undefined) return
    const { value, selectionStart, selectionEnd } = box
    const start = selectionStart ?? value.length
    flushSync(() =>
      field.onChange(
        value.slice(0, start) + blank + value.slice(selectionEnd ?? start)
      )
    )
    box.focus()
    box.setSelectionRange(start + blank.length, start + blank.length)
  }
  return (
    <>
      {fields.map((field, at) => (
        <TextField
          key={field.label}
          {...field}
          ref={(box) => {
            boxes.current[at] = box
          }}
          onFocus={() => {
            last.current = at
          }}
        />
      ))}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1.5 text-sm font-medium">
          <span aria-hidden>Put in a date</span>
          <InfoTip label="What the dates in a text stand for">
            Eido fills these in each time it runs, from the date alone. Change
            the 5 or the 7 to any day you need.
          </InfoTip>
        </div>
        <div
          role="group"
          aria-label="Put in a date"
          className="flex flex-wrap gap-1.5"
        >
          {[...(hasDue ? [DUE] : []), ...BLANKS].map(({ blank, label }) => (
            <Button
              key={blank}
              variant="outline"
              className="min-h-11 rounded-full px-3.5 font-normal"
              onClick={() => insert(blank)}
            >
              <Plus aria-hidden />
              {label}
            </Button>
          ))}
        </div>
      </div>
    </>
  )
}
