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
  Lightbulb,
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
  seeWords,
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
import type { EditRules } from "@/components/access/access-controls"
import {
  areasFor,
  hidesBoth,
  levelAt,
  lineOf,
  nameOf,
  partsOf,
  placeOf,
  sameLevel,
  sameRules,
  type AccessPair,
} from "@/lib/access/draft"
import { moveTo, stopIndex, type ShownPair } from "@/lib/access/sentence"

const AREA_ICONS: Readonly<Record<AccessArea, LucideIcon>> = {
  email: Mail,
  texts: MessageSquare,
  money: Banknote,
  docs: FileText,
  calendar: Calendar,
  todos: CircleCheck,
  memories: Lightbulb,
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

/** What it does with changes, where a cell has room for two words. */
const DOES = [undefined, "Asks first", "Some unasked"] as const

/** The arrow keys, as steps along a row and from row to row. */
const MOVES: Readonly<Partial<Record<string, readonly [number, number]>>> = {
  ArrowRight: [1, 0],
  ArrowLeft: [-1, 0],
  ArrowDown: [0, 1],
  ArrowUp: [0, -1],
}

/** How full each stop makes the bar, in parts. The lengths of a summary fill theirs bit by bit. */
const FILLED: readonly number[] = [0, 1, 2, 3, 10 / 3, 11 / 3, 4, 5]

/**
 * How much gets through, as a bar in five parts. What the draft takes away stays as a trace. A mark
 * stands at its end, for the finger.
 */
function Meter({
  now,
  was,
  changed,
  on,
}: {
  now: number
  was: number
  changed: boolean
  on: boolean
}) {
  const part = (full: number, index: number) => ({
    width: `${String(Math.min(Math.max(full - index, 0), 1) * 100)}%`,
  })
  return (
    <span
      aria-hidden
      data-meter={now}
      className="relative flex max-w-32 flex-1 gap-0.5"
    >
      {ZONES.map((zone, index) => (
        <span
          key={zone}
          className={cn(
            "relative h-1.5 flex-1 overflow-hidden rounded-xs",
            on ? "bg-primary-foreground/20" : "bg-muted"
          )}
        >
          {changed && was > now ? (
            <span
              className="absolute inset-y-0 left-0 bg-wait/40"
              style={part(was, index)}
            />
          ) : null}
          <span
            className={cn(
              "absolute inset-y-0 left-0",
              changed ? "bg-wait" : "bg-current"
            )}
            style={part(now, index)}
          />
        </span>
      ))}
      <span
        className={cn(
          "absolute top-1/2 h-3.5 w-1 -translate-1/2 rounded-full",
          changed ? "bg-wait" : now === 0 ? "bg-muted-foreground" : "bg-current"
        )}
        style={{ left: `${String((now / ZONES.length) * 100)}%` }}
      />
    </span>
  )
}

/** How far a finger goes from one stop to the next. A cell is too narrow to go by its width. */
const STEP_PX = 20
/** Less than this is a tap. */
const SLOP_PX = 8
/** How many parties a phone has room for. */
const FIT = 3

/** The keys that give a cell a stop less or more. */
const LESS_OR_MORE: Readonly<Partial<Record<string, number>>> = {
  "+": 1,
  "=": 1,
  "-": -1,
}

type Drag = {
  x: number
  /** The rules it began at. */
  from: GateAccessRules
  start: number
  moved: boolean
}

/**
 * Who gets what, as a table: areas down the side, whoever gets something across the top, and in each
 * cell how much, as a bar and in words. Dragging a cell sideways gives more or less at once; a tap opens
 * all of its rule right under its row. The dashed line is where the Mac ends.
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
  onEdit,
  onRelease,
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
  onEdit: EditRules
  /** A drag ended, so the next one is a new step to undo. */
  onRelease: () => void
}) {
  const body = React.useRef<HTMLTableSectionElement>(null)
  const panel = React.useId()
  const drag = React.useRef<Drag | null>(null)
  /** The click that ends a drag opens nothing. */
  const dragged = React.useRef(false)
  /** The cell being dragged, which says over the finger what it is at. */
  const [held, setHeld] = React.useState<string | null>(null)
  // With more than a phone has room for, a finger has to be able to scroll sideways.
  const scrolls = parties.length > FIT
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

  /** What makes a cell one to drag. */
  function pulls(at: ShownPair, see: number) {
    const key = `${at.thing} ${at.party}`
    const end = () => {
      if (drag.current?.moved === true) onRelease()
      drag.current = null
      setHeld(null)
    }
    return {
      onPointerDown: (event: React.PointerEvent) => {
        dragged.current = false
        if (event.button !== 0 || (scrolls && event.pointerType === "touch"))
          return
        drag.current = {
          x: event.clientX,
          from: draft,
          start: stopIndex(see),
          moved: false,
        }
      },
      onPointerMove: (event: React.PointerEvent) => {
        const now = drag.current
        if (now === null) return
        const by = event.clientX - now.x
        if (!now.moved) {
          if (Math.abs(by) < SLOP_PX) return
          now.moved = true
          dragged.current = true
          // It goes on when the finger leaves the cell.
          event.currentTarget.setPointerCapture(event.pointerId)
          setHeld(key)
        }
        const rules = moveTo(now.from, at, now.start + Math.round(by / STEP_PX))
        if (!sameRules(rules, draft)) onEdit(rules, `cell ${key}`, at)
      },
      onPointerUp: end,
      onPointerCancel: end,
    }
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
    const at = { thing, party: party.id, area: place.area }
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
          {...(party.reads
            ? { ...pulls(at, see), "aria-keyshortcuts": "+ -" }
            : {})}
          onClick={() => {
            if (dragged.current) dragged.current = false
            else if (on) onClose()
            else onPick({ thing, party: party.id })
          }}
          onKeyDown={(event) => {
            dragged.current = false
            const by = LESS_OR_MORE[event.key]
            if (
              by === undefined ||
              !party.reads ||
              event.metaKey ||
              event.ctrlKey
            ) {
              keys(event, column, row)
              return
            }
            event.preventDefault()
            onEdit(moveTo(draft, at, stopIndex(see) + by), undefined, at)
          }}
          className={cn(
            "relative flex min-h-14 w-full flex-col gap-1 rounded-lg px-2 py-2 text-left leading-tight outline-none select-none focus-visible:ring-3 focus-visible:ring-ring/50",
            on ? "bg-primary text-primary-foreground" : "hover:bg-muted",
            party.reads && "cursor-ew-resize",
            // Up and down still scroll the page.
            party.reads && !scrolls && "touch-pan-y"
          )}
        >
          {held === `${thing} ${party.id}` ? (
            <span
              aria-hidden
              data-held
              className="absolute right-0 bottom-full z-20 rounded-lg bg-popover px-3 py-2 text-sm whitespace-nowrap text-popover-foreground shadow-lg ring-1 ring-foreground/10"
            >
              {seeWords(see, place.area)}
            </span>
          ) : null}
          {/* What never changes is not said on every row, only to who cannot see the column. */}
          {party.reads ? (
            <>
              {" "}
              <span className="flex min-h-3.5 items-center gap-1.5">
                <Meter
                  now={FILLED[stopIndex(see)] ?? 0}
                  was={FILLED[stopIndex(before)] ?? 0}
                  changed={changed}
                  on={on}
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
                    (changed
                      ? "text-wait"
                      : see === 0 && "text-muted-foreground")
                )}
              >
                {gets}
              </span>
            </>
          ) : (
            <span
              className={cn(
                "flex items-center gap-1.5",
                !on && (changed ? "text-wait" : "text-muted-foreground")
              )}
            >
              {DOES[now.act] ?? "Only reads"}
              {own ? (
                <span
                  aria-hidden
                  className="size-1.5 rounded-full bg-current"
                />
              ) : null}
            </span>
          )}
          {(party.reads ? notes : []).map((note) => (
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
          minWidth: `${String(6.5 + parties.length * (scrolls ? 5.75 : 5.25))}rem`,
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
