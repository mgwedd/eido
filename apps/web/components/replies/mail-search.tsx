"use client"

import * as React from "react"
import { Search } from "lucide-react"
import type { CoreApiMailList } from "@eido/schemas"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@eido/ui/components/input-group"
import { Toggle } from "@eido/ui/components/toggle"
import { FilterPills } from "@/components/list-parts"
import type { MailFilters } from "@/lib/replies/core"
import { oneLine } from "@/lib/replies/plain"

/** What the indexed mail can be filtered by. */
export type Known = Pick<
  CoreApiMailList,
  "accounts" | "hasTexts" | "hasAttachments"
>

const FLAGS = [
  { flag: "unread", label: "Unread" },
  { flag: "texts", label: "Texts" },
  { flag: "attachment", label: "With files" },
] as const

/** Search, and the filters that can find something. One that is on always shows, to turn it off. */
export function MailSearch({
  known,
  filters,
  onChange,
}: {
  /** Null until the list has been read once. */
  known: Known | null
  filters: MailFilters
  onChange: (filters: MailFilters) => void
}) {
  const [typed, setTyped] = React.useState(filters.q)
  const accounts = known?.accounts ?? []
  const can = {
    // Only a mailbox whose unread state was read can be filtered by it.
    unread: accounts.some(
      ({ id, unreadKnown }) =>
        unreadKnown && (filters.account === "" || filters.account === id)
    ),
    texts: known?.hasTexts === true,
    attachment: known?.hasAttachments === true,
  }
  const flags = FLAGS.filter(({ flag }) => can[flag] || filters[flag])
  return (
    <>
      <form
        role="search"
        onSubmit={(event) => {
          event.preventDefault()
          onChange({ ...filters, q: typed.trim() })
        }}
      >
        <InputGroup className="h-11">
          <InputGroupAddon>
            <Search aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            enterKeyHint="search"
            aria-label="Search conversations"
            placeholder="Search conversations"
            autoComplete="off"
            maxLength={200}
            value={typed}
            onChange={(event) => {
              const next = event.currentTarget.value
              setTyped(next)
              // Core finds whole words, so it is asked on Enter; an emptied box shows all again.
              if (next === "") onChange({ ...filters, q: "" })
            }}
          />
        </InputGroup>
      </form>
      {accounts.length > 1 || filters.account !== "" ? (
        <FilterPills
          label="Mailbox"
          value={filters.account}
          options={[
            { value: "", label: "All mailboxes" },
            ...accounts.map(({ id, label }) => ({
              value: id,
              label: oneLine(label, id),
            })),
          ]}
          onChange={(account) => onChange({ ...filters, account })}
        />
      ) : null}
      {flags.length === 0 ? null : (
        <div
          role="group"
          aria-label="Show only"
          className="flex flex-wrap gap-1"
        >
          {flags.map(({ flag, label }) => (
            <Toggle
              key={flag}
              variant="outline"
              className="h-auto min-h-11 rounded-full px-4 aria-pressed:bg-foreground aria-pressed:text-background"
              pressed={filters[flag]}
              onPressedChange={(on) => onChange({ ...filters, [flag]: on })}
            >
              {label}
            </Toggle>
          ))}
        </div>
      )}
    </>
  )
}
