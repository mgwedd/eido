"use client"

import * as React from "react"
import { Search, Sparkles } from "lucide-react"
import { Button } from "@eido/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@eido/ui/components/dropdown-menu"
import { Input } from "@eido/ui/components/input"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@eido/ui/components/input-group"
import { Label } from "@eido/ui/components/label"
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@eido/ui/components/popover"
import type { CoreApiMailList } from "@eido/schemas"
import { ShortcutKeys } from "@/components/shortcuts-provider"
import type { MailFilters } from "@/lib/mail/filters"
import { shortDay } from "@/lib/mail/labels"

/** The design's pill, with a 44px target around it on a phone. */
const CHIP =
  "relative h-6 rounded-full px-2.5 text-xs after:absolute after:-inset-x-0.5 after:-inset-y-2.5 md:after:hidden"

const chipVariant = (active: boolean) => (active ? "default" : "outline")

type Known = Pick<CoreApiMailList, "accounts" | "hasTexts" | "hasAttachments">

interface FilterProps {
  filters: MailFilters
  onChange: (change: Partial<MailFilters>) => void
}

export function MailSearch({
  filters,
  onChange,
  onAsk,
}: FilterProps & { onAsk: () => void }) {
  const question = filters.q.trim()
  return (
    <div className="mt-3.5 mb-2.5 flex flex-col gap-1.5">
      <InputGroup className="h-11 rounded-lg border-border bg-card md:h-10">
        <InputGroupInput
          type="search"
          aria-label="Search or ask"
          placeholder="Search or ask, e.g. “what did the roofer quote?”"
          autoComplete="off"
          maxLength={200}
          value={filters.q}
          onChange={(event) => onChange({ q: event.target.value })}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey))
              return
            event.preventDefault()
            onAsk()
          }}
        />
        <InputGroupAddon>
          <Search aria-hidden />
        </InputGroupAddon>
      </InputGroup>
      {question === "" ? null : (
        <Button
          variant="ghost"
          className="min-h-11 w-full justify-start px-3 md:min-h-8"
          onClick={onAsk}
        >
          <Sparkles aria-hidden />
          <span className="min-w-0 truncate">Ask Eido “{question}”</span>
          <span className="ml-auto">
            <ShortcutKeys keys={["⌘", "↵"]} />
          </span>
        </Button>
      )}
    </div>
  )
}

function AccountChip({
  accounts,
  filters,
  onChange,
}: FilterProps & Pick<Known, "accounts">) {
  const current = accounts.find((account) => account.id === filters.account)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button className={`${CHIP} max-w-full font-semibold`} />}
      >
        <span className="truncate">
          {filters.account === ""
            ? "All accounts"
            : (current?.label ?? filters.account)}
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-auto max-w-(--available-width)">
        <DropdownMenuRadioGroup
          value={filters.account}
          onValueChange={(value: unknown) => {
            if (typeof value === "string") onChange({ account: value })
          }}
        >
          <DropdownMenuRadioItem
            value=""
            closeOnClick
            className="min-h-11 md:min-h-8"
          >
            All accounts
          </DropdownMenuRadioItem>
          {accounts.map((account) => (
            <DropdownMenuRadioItem
              key={account.id}
              value={account.id}
              closeOnClick
              className="min-h-11 md:min-h-8"
            >
              {account.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A chip that opens a small form; the form starts from the filter each time it opens. */
function FormChip({
  label,
  title,
  active,
  onApply,
  onClear,
  children,
}: {
  label: string
  title: string
  active: boolean
  onApply: (form: FormData) => void
  onClear: () => void
  children: React.ReactNode
}) {
  const [open, setOpen] = React.useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant={chipVariant(active)}
            className={`${CHIP} max-w-full`}
          />
        }
      >
        <span className="truncate">{label}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72">
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            onApply(new FormData(event.currentTarget))
            setOpen(false)
          }}
        >
          <PopoverTitle className="text-sm">{title}</PopoverTitle>
          {children}
          <div className="flex justify-end gap-2">
            {active ? (
              <Button
                variant="ghost"
                className="min-h-11 md:min-h-8"
                onClick={() => {
                  onClear()
                  setOpen(false)
                }}
              >
                Clear
              </Button>
            ) : null}
            <Button type="submit" className="min-h-11 md:min-h-8">
              Apply
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  )
}

const field = (form: FormData, name: string): string => {
  const value = form.get(name)
  return typeof value === "string" ? value.trim() : ""
}

function dateLabel({ from, to }: MailFilters, now: Date): string {
  if (from !== "" && to !== "")
    return from === to
      ? shortDay(from, now)
      : `${shortDay(from, now)} to ${shortDay(to, now)}`
  if (from !== "") return `Since ${shortDay(from, now)}`
  return to === "" ? "Date" : `Until ${shortDay(to, now)}`
}

function FlagChip({
  label,
  active,
  onToggle,
}: {
  label: string
  active: boolean
  onToggle: () => void
}) {
  return (
    <Button
      variant={chipVariant(active)}
      className={CHIP}
      aria-pressed={active}
      onClick={onToggle}
    >
      {label}
    </Button>
  )
}

/**
 * The filters that can work for what is indexed. One that is set is always shown, so it can be
 * taken off again.
 */
export function MailChips({
  known,
  filters,
  now,
  onChange,
}: FilterProps & { known: Known; now: Date }) {
  const { accounts, hasTexts, hasAttachments } = known
  const chosen = accounts.filter(
    (account) => filters.account === "" || account.id === filters.account
  )
  const unreadKnown = chosen.some((account) => account.unreadKnown)
  const dated = filters.from !== "" || filters.to !== ""
  return (
    <div
      role="group"
      aria-label="Filters"
      className="mb-2 flex flex-wrap gap-1.5 max-md:gap-y-4 max-md:py-2"
    >
      {accounts.length > 1 || filters.account !== "" ? (
        <AccountChip
          accounts={accounts}
          filters={filters}
          onChange={onChange}
        />
      ) : null}
      {unreadKnown || filters.unread ? (
        <FlagChip
          label="Unread"
          active={filters.unread}
          onToggle={() => onChange({ unread: !filters.unread })}
        />
      ) : null}
      <FormChip
        label={filters.person.trim() === "" ? "Person" : filters.person}
        title="Person"
        active={filters.person.trim() !== ""}
        onApply={(form) => onChange({ person: field(form, "person") })}
        onClear={() => onChange({ person: "" })}
      >
        <Input
          name="person"
          aria-label="Name or address"
          placeholder="Name or address"
          autoComplete="off"
          maxLength={200}
          defaultValue={filters.person}
        />
      </FormChip>
      <FormChip
        label={dateLabel(filters, now)}
        title="Date"
        active={dated}
        onApply={(form) => {
          const from = field(form, "from")
          const to = field(form, "to")
          // Days in the wrong order are put right rather than matching nothing.
          onChange(
            from !== "" && to !== "" && from > to
              ? { from: to, to: from }
              : { from, to }
          )
        }}
        onClear={() => onChange({ from: "", to: "" })}
      >
        <Label className="flex flex-col items-start gap-1.5">
          From
          <Input type="date" name="from" defaultValue={filters.from} />
        </Label>
        <Label className="flex flex-col items-start gap-1.5">
          To
          <Input type="date" name="to" defaultValue={filters.to} />
        </Label>
      </FormChip>
      {hasTexts || filters.texts ? (
        <FlagChip
          label="Texts"
          active={filters.texts}
          onToggle={() => onChange({ texts: !filters.texts })}
        />
      ) : null}
      {hasAttachments || filters.attachment ? (
        <FlagChip
          label="Has attachment"
          active={filters.attachment}
          onToggle={() => onChange({ attachment: !filters.attachment })}
        />
      ) : null}
    </div>
  )
}
