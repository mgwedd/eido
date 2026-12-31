"use client"

import * as React from "react"
import {
  Asterisk,
  Banknote,
  Building2,
  Calendar,
  ChevronRight,
  CircleCheck,
  FileText,
  Hash,
  ListFilter,
  Mail,
  MessageSquare,
  User,
  Users,
  type LucideIcon,
} from "lucide-react"

import {
  ACCESS_AREAS,
  areaThing,
  AREA_WORDS,
  seeShort,
  seeZone,
  type AccessArea,
  type AccessParty,
  type GateAccessRules,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@eido/ui/components/table"
import { cn } from "@eido/ui/lib/utils"
import {
  areasFor,
  hidesBoth,
  levelAt,
  lineOf,
  nameOf,
  partsOf,
  placeOf,
  sameLevel,
  type AccessPair,
} from "@/lib/access/draft"
import type { ShownPair } from "@/lib/access/sentence"

const AREA_ICONS: Readonly<Record<AccessArea, LucideIcon>> = {
  email: Mail,
  texts: MessageSquare,
  money: Banknote,
  docs: FileText,
  calendar: Calendar,
  todos: CircleCheck,
}

const GROUP_ICONS = {
  person: User,
  company: Building2,
  sender: Users,
  topic: Hash,
} as const

function iconOf(rules: GateAccessRules, thing: string): LucideIcon {
  const { area, item, topic, who } = partsOf(rules, thing) ?? {}
  if (topic !== undefined && who !== undefined) return ListFilter
  const group = topic ?? who
  if (group !== undefined) return GROUP_ICONS[group.kind]
  return item === undefined && area !== undefined ? AREA_ICONS[area] : Asterisk
}

/** Whether it counts in more than one area, so that a cell has to say which one it is about. */
const many = (rules: GateAccessRules, thing: string): boolean =>
  areasFor(partsOf(rules, thing) ?? {}).length > 1

/** The area its cells are about, where that does not go without saying. */
const lookedAt = (rules: GateAccessRules, thing: string, area: AccessArea) =>
  many(rules, thing) ? (
    <span className="block text-xs font-normal text-muted-foreground">
      in {AREA_WORDS[placeOf(rules, thing, area).area]}
    </span>
  ) : null

/** The parts of the bar, from the least that can get through to all of it. */
const ZONES = ["count", "who", "about", "summary", "every"] as const

const filled = (see: number): number =>
  ZONES.findIndex((zone) => zone === seeZone(see)) + 1

/** What it does with changes, where a cell has room for two words. */
const DOES = [undefined, "Asks first", "Some unasked"] as const

/** The arrow keys, as steps along a row and from row to row. */
const MOVES: Readonly<Partial<Record<string, readonly [number, number]>>> = {
  ArrowRight: [1, 0],
  ArrowLeft: [-1, 0],
  ArrowDown: [0, 1],
  ArrowUp: [0, -1],
}

/** How much gets through, as a bar in five parts. What the draft takes away stays as a trace. */
function Meter({
  now,
  was,
  changed,
  on,
  quiet,
}: {
  now: number
  was: number
  changed: boolean
  on: boolean
  quiet: boolean
}) {
  return (
    <span aria-hidden data-meter={now} className="flex max-w-32 flex-1 gap-0.5">
      {ZONES.map((zone, index) => (
        <span
          key={zone}
          className={cn(
            "h-1.5 max-w-6 flex-1 rounded-xs",
            index < now
              ? changed
                ? "bg-wait"
                : quiet
                  ? "bg-muted-foreground"
                  : "bg-current"
              : changed && index < was
                ? "bg-wait/40"
                : on
                  ? "bg-primary-foreground/20"
                  : "bg-muted"
          )}
        />
      ))}
    </span>
  )
}

/**
 * Who gets what, as a table: areas down the side, whoever gets something across the top, and in each
 * cell how much, as a bar and in words. A cell opens its rule right under its row, which is the one
 * place to change it. The dashed line is where the Mac ends.
 */
export function AccessTable({
  saved,
  draft,
  parties,
  others,
  things,
  more,
  selection,
  open,
  children,
  onPick,
  onClose,
}: {
  saved: GateAccessRules
  draft: GateAccessRules
  /** Who has a column, those on the Mac first. */
  parties: readonly AccessParty[]
  /** Who gets nothing and has none; picking one gives it a column. */
  others: readonly AccessParty[]
  /** The rules about senders, topics and items that have a row, under the areas. */
  things: readonly string[]
  /** The way to the rest of them. */
  more?: { label: string; run: () => void }
  selection: ShownPair
  /** Whether the rule of the selected cell is open. */
  open: boolean
  /** The open rule. */
  children: React.ReactNode
  onPick: (pair: AccessPair) => void
  onClose: () => void
}) {
  const body = React.useRef<HTMLTableSectionElement>(null)
  const panel = React.useId()
  const outside = parties.findIndex((party) => party.zone !== "mac")
  const inside = outside < 0 ? parties.length : outside
  const edge = (index: number) =>
    index === outside && "border-l border-dashed border-l-muted-foreground"
  const rows = [...ACCESS_AREAS.map(areaThing), ...things]
  const yours = parties.some((party) =>
    rows.some((thing) => lineOf(draft, { thing, party: party.id }))
  )

  function keys(event: React.KeyboardEvent, column: number, row: number) {
    const move = MOVES[event.key]
    if (move === undefined) return
    event.preventDefault()
    body.current
      ?.querySelector<HTMLElement>(
        `[data-at="${String(column + move[0])} ${String(row + move[1])}"]`
      )
      ?.focus()
  }

  function cell(
    thing: string,
    party: AccessParty,
    column: number,
    row: number
  ) {
    const place = placeOf(draft, thing, selection.area)
    const now = levelAt(draft, place, party.id)
    const was = levelAt(saved, place, party.id)
    const changed = !sameLevel(now, was)
    const own = lineOf(draft, { thing, party: party.id }) !== undefined
    const shown = thing === selection.thing && party.id === selection.party
    const on = shown && open
    // eido reads all that is connected, on the Mac, whatever the rules say.
    const [see, before] = party.reads ? [now.see, was.see] : [100, 100]
    const gets = seeShort(see)
    const notes = [
      party.reads && hidesBoth(now) ? "Both hidden" : undefined,
      DOES[now.act],
    ].filter((note) => note !== undefined)
    return (
      <TableCell
        key={party.id}
        className={cn("p-0.5 align-top whitespace-normal", edge(column))}
      >
        <button
          type="button"
          data-cell={`${thing} ${party.id}`}
          data-at={`${String(column)} ${String(row)}`}
          data-shown={shown ? "" : undefined}
          aria-expanded={on}
          aria-controls={on ? panel : undefined}
          aria-label={[
            `${nameOf(draft, thing)}${many(draft, thing) ? ` in ${AREA_WORDS[place.area]}` : ""} for ${party.name}`,
            gets,
            ...notes,
            own ? "your rule" : undefined,
            changed ? "changed" : undefined,
          ]
            .filter((part) => part !== undefined)
            .join(", ")}
          onClick={() => (on ? onClose() : onPick({ thing, party: party.id }))}
          onKeyDown={(event) => keys(event, column, row)}
          className={cn(
            "flex min-h-14 w-full flex-col gap-1 rounded-lg px-2 py-2 text-left leading-tight outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
            on ? "bg-primary text-primary-foreground" : "hover:bg-muted"
          )}
        >
          <span className="flex min-h-2 items-center gap-1">
            <Meter
              now={filled(see)}
              was={filled(before)}
              changed={changed}
              on={on}
              quiet={!party.reads}
            />
            {/* Its place is kept, so that the bars are all as long. */}
            <span
              aria-hidden
              className={cn("size-1.5 rounded-full", own && "bg-current")}
            />
          </span>
          <span
            className={cn(
              "font-medium",
              !on &&
                (changed ? "text-wait" : see === 0 && "text-muted-foreground")
            )}
          >
            {gets}
          </span>
          {notes.map((note) => (
            <span
              key={note}
              className={cn(
                "text-xs",
                on ? "text-primary-foreground/80" : "text-muted-foreground"
              )}
            >
              {note}
            </span>
          ))}
        </button>
      </TableCell>
    )
  }

  const plain = "hover:bg-transparent has-aria-expanded:bg-transparent"
  const pinned = "sticky left-0 z-1 bg-background"
  return (
    <div className="flex flex-col">
      {/* Three fit a phone. With more, one is cut off, which shows that there is more to scroll to. */}
      <Table
        aria-label="Who gets what"
        className="table-fixed"
        style={{
          minWidth: `${String(6.5 + parties.length * (parties.length > 3 ? 5.75 : 5.25))}rem`,
        }}
      >
        <TableHeader className="[&_tr:first-child]:border-0">
          <TableRow className={plain}>
            <td className={cn("w-26 @2xl/access:w-40", pinned)} />
            {inside === 0 ? null : (
              <TableHead
                scope="colgroup"
                colSpan={inside}
                className="h-8 pt-2 text-xs font-normal text-muted-foreground"
              >
                On your Mac
              </TableHead>
            )}
            {outside < 0 ? null : (
              <TableHead
                scope="colgroup"
                colSpan={parties.length - inside}
                className={cn(
                  "h-8 pt-2 text-xs font-normal text-muted-foreground",
                  edge(outside)
                )}
              >
                Outside your Mac
              </TableHead>
            )}
          </TableRow>
          <TableRow className={plain}>
            <td className={pinned} />
            {parties.map((party, index) => (
              <TableHead
                key={party.id}
                scope="col"
                data-party={party.id}
                className={cn(
                  "h-auto pb-2 align-bottom whitespace-normal",
                  edge(index)
                )}
              >
                {party.name}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody ref={body}>
          {rows.map((thing, row) => {
            const Icon = iconOf(draft, thing)
            return (
              <React.Fragment key={thing}>
                <TableRow className={plain}>
                  <TableHead
                    scope="row"
                    data-thing={thing}
                    className={cn(
                      "h-auto pl-4 whitespace-normal @2xl/access:pl-6",
                      pinned
                    )}
                  >
                    <span className="flex items-center gap-2">
                      <Icon
                        aria-hidden
                        className="hidden size-4 shrink-0 text-muted-foreground @2xl/access:block"
                      />
                      <span className="min-w-0 wrap-break-word">
                        {nameOf(draft, thing)}
                        {lookedAt(draft, thing, selection.area)}
                      </span>
                    </span>
                  </TableHead>
                  {parties.map((party, column) =>
                    cell(thing, party, column, row)
                  )}
                </TableRow>
                {open && thing === selection.thing ? (
                  <TableRow className={plain}>
                    <TableCell
                      id={panel}
                      colSpan={parties.length + 1}
                      className="p-0 whitespace-normal"
                    >
                      {/* As wide as what holds the table, also where the table is wider and scrolls. */}
                      <div className="sticky left-0 w-[100cqw] bg-card">
                        {children}
                      </div>
                    </TableCell>
                  </TableRow>
                ) : null}
              </React.Fragment>
            )
          })}
        </TableBody>
      </Table>
      {others.length === 0 && !yours && more === undefined ? null : (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t px-4 py-2 @2xl/access:px-6">
          {others.length === 0 ? null : (
            <NativeSelect
              aria-label="Add a model"
              className="[&_select]:h-11"
              value=""
              onChange={({ target }) => {
                if (target.value !== "")
                  onPick({ thing: selection.thing, party: target.value })
              }}
            >
              <NativeSelectOption value="">Add a model</NativeSelectOption>
              {others.map(({ id, name }) => (
                <NativeSelectOption key={id} value={id}>
                  {name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
          {yours ? (
            <span
              aria-hidden
              className="flex items-center gap-2 text-xs text-muted-foreground"
            >
              <span className="size-1.5 rounded-full bg-foreground" />
              Your rule
            </span>
          ) : null}
          {more === undefined ? null : (
            <Button
              variant="ghost"
              className="ml-auto min-h-11"
              onClick={more.run}
            >
              {more.label}
              <ChevronRight aria-hidden />
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
