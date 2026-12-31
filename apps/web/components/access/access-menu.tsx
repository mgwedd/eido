"use client"

import * as React from "react"
import { ChevronDown } from "lucide-react"

import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@eido/ui/components/dropdown-menu"

const ITEM = "min-h-11"

export type Choice = { value: string; text: string; disabled?: boolean }

/** One of a few, in a menu. */
export function ChoiceItems({
  label,
  value,
  choices,
  why,
  onPick,
}: {
  label: string
  value: string
  choices: readonly Choice[]
  /** Why some of them are off. */
  why?: string
  onPick: (value: string) => void
}) {
  const id = React.useId()
  return (
    <>
      <DropdownMenuRadioGroup
        aria-label={label}
        aria-describedby={why === undefined ? undefined : id}
        value={value}
        onValueChange={(next: unknown) => {
          if (typeof next === "string" && next !== value) onPick(next)
        }}
      >
        {choices.map((choice) => (
          <DropdownMenuRadioItem
            key={choice.value}
            value={choice.value}
            disabled={choice.disabled === true}
            closeOnClick
            className={ITEM}
          >
            {choice.text}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
      {why === undefined ? null : (
        <p id={id} className="max-w-64 px-3 py-2 text-sm text-muted-foreground">
          {why}
        </p>
      )}
    </>
  )
}

/** Any of a few, in a menu that stays open while they are ticked. */
export function TickItems<T extends string>({
  options,
  picked,
  locked,
  onChange,
}: {
  options: readonly { value: T; text: string }[]
  picked: readonly T[]
  /** Those that stay as they are. */
  locked: readonly T[]
  onChange: (picked: T[], changed: T) => void
}) {
  return options.map(({ value, text }) => (
    <DropdownMenuCheckboxItem
      key={value}
      checked={picked.includes(value)}
      disabled={locked.includes(value)}
      onCheckedChange={(on) =>
        onChange(
          on ? [...picked, value] : picked.filter((one) => one !== value),
          value
        )
      }
      className={ITEM}
    >
      {text}
    </DropdownMenuCheckboxItem>
  ))
}

/**
 * One setting on one line: what it is, what it is at, and a menu to change it. `tip` stands beside
 * the line, because a button cannot hold another.
 */
export function MenuRow({
  label,
  value,
  icon,
  note,
  tip,
  reset,
  disabled = false,
  children,
}: {
  label: string
  value: string
  icon?: React.ReactNode
  /** Under the value: where it comes from, or why it cannot be changed. */
  note?: string | null
  tip?: React.ReactNode
  /** The way back to the next wider setting, when this one is set here. */
  reset?: { text: string; run: () => void }
  disabled?: boolean
  /** What the menu offers. */
  children: React.ReactNode
}) {
  const id = React.useId()
  const noted = note != null && note !== ""
  return (
    <div className="flex items-center gap-3 border-b last:border-b-0">
      <DropdownMenu>
        <DropdownMenuTrigger
          data-setting={label}
          aria-label={`${label}: ${value}`}
          aria-describedby={noted ? id : undefined}
          disabled={disabled}
          className="group/row -mx-2 flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-2.5 text-left text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none aria-expanded:bg-muted"
        >
          <span className="w-22 shrink-0 self-start text-muted-foreground">
            {label}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex items-start gap-2 font-medium group-disabled/row:font-normal group-disabled/row:text-muted-foreground">
              {icon}
              <span className="min-w-0">{value}</span>
            </span>
            {noted ? (
              <span id={id} className="text-xs text-muted-foreground">
                {note}
              </span>
            ) : null}
          </span>
          {disabled ? null : (
            <ChevronDown
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground"
            />
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-auto max-w-(--available-width) min-w-60"
        >
          {children}
          {reset === undefined ? null : (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem className={ITEM} onClick={reset.run}>
                {reset.text}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {tip}
    </div>
  )
}
