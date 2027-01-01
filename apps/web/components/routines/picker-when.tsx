"use client"

import * as React from "react"

import { MOST_DAYS_BEFORE, type GateRoutineWhen } from "@eido/schemas"
import { ToggleGroup, ToggleGroupItem } from "@eido/ui/components/toggle-group"
import {
  DateField,
  NumberField,
  PeopleFields,
  Pills,
  TimeField,
} from "@/components/routines/picker-parts"
import { emptyWhen, type When } from "@/lib/routines/edit"

const KINDS = [
  { value: "week", label: "Weekly" },
  { value: "month", label: "Monthly" },
  { value: "mail", label: "When mail arrives" },
  { value: "bill", label: "Before a bill" },
] as const

type Kind = (typeof KINDS)[number]["value"]

const kindOf = (when: GateRoutineWhen): Kind =>
  when.type === "time" ? when.repeat.every : when.type

const DAYS = [
  ["Mon", "Monday"],
  ["Tue", "Tuesday"],
  ["Wed", "Wednesday"],
  ["Thu", "Thursday"],
  ["Fri", "Friday"],
  ["Sat", "Saturday"],
  ["Sun", "Sunday"],
] as const

function DayToggles({
  days,
  onChange,
}: {
  days: readonly number[]
  onChange: (days: number[]) => void
}) {
  return (
    <ToggleGroup
      aria-label="Days"
      multiple
      variant="outline"
      spacing={1}
      value={days.map(String)}
      onValueChange={(next) => {
        // A routine runs on one day at least, so the last one stays.
        if (next.length > 0) onChange(next.map(Number).sort((a, b) => a - b))
      }}
      className="flex-wrap"
    >
      {DAYS.map(([short, long], at) => (
        <ToggleGroupItem
          key={long}
          value={String(at + 1)}
          aria-label={long}
          className="min-h-11 min-w-11 rounded-full px-3 aria-pressed:bg-foreground aria-pressed:text-background"
        >
          {short}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

function TimeFields({
  when,
  today,
  onChange,
}: {
  when: When<"time">
  today: string
  onChange: (when: GateRoutineWhen) => void
}) {
  const { repeat, from, ...rest } = when
  const weekly = repeat.every === "week"
  return (
    <>
      {weekly ? (
        <DayToggles
          days={repeat.days}
          onChange={(days) =>
            onChange({ ...when, repeat: { ...repeat, days } })
          }
        />
      ) : null}
      <div className="grid gap-4 @sm:grid-cols-2">
        {weekly ? null : (
          <NumberField
            label="Day of the month"
            tip={{
              label: "The last day of a month",
              text: "31 is always the last day. A month that is too short for a day uses its last one.",
            }}
            value={repeat.day}
            min={1}
            max={31}
            onChange={(day) =>
              onChange({ ...when, repeat: { ...repeat, day } })
            }
          />
        )}
        <TimeField
          value={when.time}
          onChange={(time) => onChange({ ...when, time })}
        />
        <NumberField
          label={weekly ? "Every how many weeks" : "Every how many months"}
          value={repeat.step}
          min={1}
          max={12}
          onChange={(step) =>
            onChange({
              ...when,
              repeat: { ...repeat, step },
              // Every other week or month has to count from a date.
              ...(step > 1 && from === undefined ? { from: today } : {}),
            })
          }
        />
        <DateField
          label="Not before"
          tip={{
            label: "The first date",
            text: "It never runs before this date. Every second week or month is counted from it.",
          }}
          value={from}
          onChange={(date) => onChange({ ...when, from: date })}
          onClear={() => onChange({ ...rest, repeat })}
        />
      </div>
      <Pills
        label="If your Mac was asleep then"
        value={when.missed}
        options={[
          { value: "once", label: "Run once when it wakes" },
          { value: "skip", label: "Leave it out" },
        ]}
        onChange={(missed) => onChange({ ...when, missed })}
      />
    </>
  )
}

function MailFields({
  when,
  onChange,
}: {
  when: When<"mail">
  onChange: (when: GateRoutineWhen) => void
}) {
  const { people } = when
  /** Kept while anyone's answer counts, so changing back brings the names back. */
  const [named, setNamed] = React.useState(people)
  return (
    <>
      <Pills
        label="Whose mail"
        tip={{
          label: "What mail can do here",
          text: "Only mail whose sender’s address checks out starts this. Nothing a mail says can change the routine.",
        }}
        value={
          people === undefined ? "any" : when.answers ? "answers" : "people"
        }
        options={[
          { value: "people", label: "From these people" },
          { value: "answers", label: "Their answers to me" },
          { value: "any", label: "Anyone’s answer to me" },
        ]}
        onChange={(whose) => {
          if (whose === "any") {
            setNamed(people)
            onChange({ type: "mail", answers: true })
          } else
            onChange({
              type: "mail",
              answers: whose === "answers",
              people: people ?? named ?? { name: "", match: [] },
            })
        }}
      />
      {people === undefined ? null : (
        <PeopleFields
          value={people}
          onChange={(next) => onChange({ ...when, people: next })}
        />
      )}
    </>
  )
}

/** What starts a routine. A kind picked again has what it had before. */
export function WhenPicker({
  when,
  today,
  onChange,
}: {
  when: GateRoutineWhen
  today: string
  onChange: (when: GateRoutineWhen) => void
}) {
  const [kept, setKept] = React.useState<
    Partial<Record<Kind, GateRoutineWhen>>
  >({})
  const kind = kindOf(when)
  const change = (to: Kind) => {
    setKept({ ...kept, [kind]: when })
    const before = kept[to]
    if (before !== undefined) return onChange(before)
    if (to === "mail" || to === "bill") return onChange(emptyWhen(to))
    const time = when.type === "time" ? when : emptyWhen("time")
    if (time.type !== "time") return
    const { step } = time.repeat
    onChange({
      ...time,
      repeat:
        to === "week"
          ? { every: "week", days: [1, 2, 3, 4, 5], step }
          : { every: "month", day: 1, step },
    })
  }
  return (
    <>
      <Pills label="Runs" value={kind} options={KINDS} onChange={change} />
      {when.type === "time" ? (
        <TimeFields when={when} today={today} onChange={onChange} />
      ) : when.type === "mail" ? (
        <MailFields when={when} onChange={onChange} />
      ) : (
        <div className="grid gap-4 @sm:grid-cols-2">
          <NumberField
            label="Days before"
            tip={{
              label: "What counts as a bill",
              text: "A bill is anything with an amount and a due date. 0 days before is the day it is due.",
            }}
            value={when.daysBefore}
            min={0}
            max={MOST_DAYS_BEFORE}
            onChange={(daysBefore) => onChange({ ...when, daysBefore })}
          />
          <TimeField
            value={when.time}
            onChange={(time) => onChange({ ...when, time })}
          />
        </div>
      )}
    </>
  )
}
