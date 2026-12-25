"use client"

import * as React from "react"

import { isCalendarDate, type GateRoutinePeople } from "@eido/schemas"
import { Field, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import { Textarea } from "@eido/ui/components/textarea"
import { UnseenNote } from "@/components/exact"
import { ProblemLine } from "@/components/trace-lines"
import { InfoTip } from "@/components/info-tip"
import { FilterPills } from "@/components/list-parts"

// The fields the pickers of a routine are made of. Each hands on only what the routine can hold, so
// a number half typed never changes the sentence.

type Tip = { label: string; text: string }

function Labelled({
  id,
  label,
  tip,
  children,
}: {
  id: string
  label: string
  tip?: Tip
  children: React.ReactNode
}) {
  return (
    <Field className="gap-1.5">
      <div className="flex items-center gap-1.5">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {tip === undefined ? null : (
          <InfoTip label={tip.label}>{tip.text}</InfoTip>
        )}
      </div>
      {children}
    </Field>
  )
}

/** One of a few, under its name. */
export function Pills<T extends string>({
  label,
  tip,
  value,
  options,
  onChange,
}: {
  label: string
  tip?: Tip
  value: T
  options: readonly { value: T; label: string }[]
  onChange: (value: T) => void
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5 text-sm font-medium">
        <span aria-hidden>{label}</span>
        {tip === undefined ? null : (
          <InfoTip label={tip.label}>{tip.text}</InfoTip>
        )}
      </div>
      <FilterPills
        label={label}
        value={value}
        options={options}
        onChange={(next) => {
          const chosen = options.find((option) => option.value === next)
          if (chosen !== undefined && next !== value) onChange(chosen.value)
        }}
      />
    </div>
  )
}

/** What is typed, one line or many. Characters nobody can see are pointed out under it. */
export function TextField({
  label,
  value,
  maxLength,
  long = false,
  ref,
  onFocus,
  onChange,
}: {
  label: string
  value: string
  maxLength: number
  long?: boolean
  ref?: React.Ref<HTMLInputElement & HTMLTextAreaElement>
  onFocus?: () => void
  onChange: (value: string) => void
}) {
  const id = React.useId()
  const props = {
    id,
    ref,
    value,
    maxLength,
    onFocus,
    autoComplete: "off",
    onChange: (
      event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>
    ) => onChange(event.target.value),
  }
  return (
    <Labelled id={id} label={label}>
      {long ? (
        <Textarea {...props} className="min-h-28" />
      ) : (
        <Input {...props} className="h-11" />
      )}
      <UnseenNote text={value} />
    </Labelled>
  )
}

const listed = (text: string): string[] =>
  text
    .split(/[,;\n]/)
    .map((one) => one.trim())
    .filter((one) => one !== "")

/** Addresses as they are typed, apart by commas or lines. */
export function AddressesField({
  label,
  tip,
  placeholder,
  autoFocus = false,
  value,
  onChange,
}: {
  label: string
  tip?: Tip
  placeholder: string
  autoFocus?: boolean
  value: readonly string[]
  onChange: (value: string[]) => void
}) {
  const id = React.useId()
  const [typed, setTyped] = React.useState(() => value.join(", "))
  return (
    <Labelled id={id} label={label} {...(tip === undefined ? {} : { tip })}>
      <Textarea
        id={id}
        value={typed}
        placeholder={placeholder}
        autoFocus={autoFocus}
        inputMode="email"
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        className="min-h-11"
        onChange={(event) => {
          setTyped(event.target.value)
          onChange(listed(event.target.value))
        }}
      />
      <UnseenNote text={typed} />
    </Labelled>
  )
}

/** Whose mail it is about: the name in the sentence, and what that name stands for. */
export function PeopleFields({
  value,
  onChange,
}: {
  value: GateRoutinePeople
  onChange: (value: GateRoutinePeople) => void
}) {
  return (
    <>
      <TextField
        label="Name"
        value={value.name}
        maxLength={80}
        onChange={(name) => onChange({ ...value, name })}
      />
      <AddressesField
        label="Their addresses or domains"
        tip={{
          label: "Which addresses count",
          text: "Only mail that really comes from these counts. A domain such as hill.example stands for everyone there.",
        }}
        placeholder="name@example.com"
        value={value.match}
        onChange={(match) => onChange({ ...value, match })}
      />
    </>
  )
}

/** A whole number. What is half typed or out of range stays in the box alone. */
export function NumberField({
  label,
  tip,
  value,
  min,
  max,
  onChange,
  onClear,
}: {
  label: string
  tip?: Tip
  value: number | undefined
  min: number
  max: number
  onChange: (value: number) => void
  /** Present when it may be left empty. */
  onClear?: () => void
}) {
  const id = React.useId()
  const [typed, setTyped] = React.useState<string>()
  const shown = typed ?? (value === undefined ? "" : String(value))
  const fits = (text: string) =>
    /^\d+$/.test(text) && Number(text) >= min && Number(text) <= max
  const wrong = shown === "" ? onClear === undefined : !fits(shown)
  return (
    <Labelled id={id} label={label} {...(tip === undefined ? {} : { tip })}>
      <Input
        id={id}
        inputMode="numeric"
        autoComplete="off"
        className="h-11 max-w-28"
        value={shown}
        aria-invalid={wrong || undefined}
        aria-describedby={wrong ? `${id}-range` : undefined}
        onChange={(event) => {
          const text = event.target.value.trim()
          setTyped(text)
          if (fits(text)) onChange(Number(text))
          else if (text === "") onClear?.()
        }}
        onBlur={() => setTyped(undefined)}
      />
      {wrong ? (
        <ProblemLine id={`${id}-range`}>
          {`From ${String(min)} to ${String(max)}`}
        </ProblemLine>
      ) : null}
    </Labelled>
  )
}

export function TimeField({
  value,
  onChange,
}: {
  value: string
  onChange: (value: string) => void
}) {
  const id = React.useId()
  return (
    <Labelled id={id} label="Time">
      <Input
        id={id}
        type="time"
        className="h-11 max-w-40"
        value={value}
        onChange={(event) => {
          // A browser says "" while a time is half typed.
          if (event.target.value !== "") onChange(event.target.value)
        }}
      />
    </Labelled>
  )
}

export function DateField({
  label,
  tip,
  value,
  onChange,
  onClear,
}: {
  label: string
  tip?: Tip
  value: string | undefined
  onChange: (value: string) => void
  /** Present when it may be left empty. */
  onClear?: () => void
}) {
  const id = React.useId()
  return (
    <Labelled id={id} label={label} {...(tip === undefined ? {} : { tip })}>
      <Input
        id={id}
        type="date"
        className="h-11 max-w-48"
        value={value ?? ""}
        onChange={(event) => {
          const { value: next } = event.target
          if (isCalendarDate(next)) onChange(next)
          else if (next === "") onClear?.()
        }}
      />
    </Labelled>
  )
}
