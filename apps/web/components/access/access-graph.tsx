"use client"

import * as React from "react"
import {
  Asterisk,
  Banknote,
  Bot,
  Building2,
  Calendar,
  CircleCheck,
  FileText,
  Hash,
  Laptop,
  Lightbulb,
  List,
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
  type AccessArea,
  type AccessDecision,
  type AccessParty,
  type GateAccessRules,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { AccessList } from "@/components/access/access-list"
import {
  levelAt,
  levelText,
  nameOf,
  partsOf,
  placeOf,
  sameLevel,
  shownExtras,
  type AccessPair,
} from "@/lib/access/draft"
import {
  alongLine,
  graphLayout,
  lineEnds,
  lineGaps,
  linePath,
  lineWidth,
  LIST_WIDTH,
  PORT,
  type Box,
} from "@/lib/access/graph"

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

/** What is selected: a pair, and which end of it asks the question the lines answer. */
export type AccessSelection = AccessPair & {
  by: "thing" | "party"
  area: AccessArea
}

/** The width drawn before the first measure, and where nothing can be measured. */
const START_WIDTH = 760
const DRAG_FROM_PX = 8
/** The node that opens the list of the rest. */
const MORE = "more"
/** How wide 1rem is at the usual text size. */
const REM_PX = 16

/** How wide the graph may be, and how large its text is, 1 being the usual size. */
function useRoom(
  stage: React.RefObject<HTMLElement | null>,
  rem: React.RefObject<HTMLElement | null>
): { width: number; scale: number } {
  const [room, setRoom] = React.useState({ width: START_WIDTH, scale: 1 })
  React.useLayoutEffect(() => {
    const [box, text] = [stage.current, rem.current]
    if (box === null || text === null) return
    const measure = () => {
      if (box.clientWidth === 0) return
      const scale = text.offsetWidth === 0 ? 1 : text.offsetWidth / REM_PX
      setRoom((old) =>
        old.width === box.clientWidth && old.scale === scale
          ? old
          : { width: box.clientWidth, scale }
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    observer.observe(text)
    return () => observer.disconnect()
  }, [stage, rem])
  return room
}

type Line = {
  pair: AccessPair
  /** The area it is looked at in. */
  area: AccessArea
  level: AccessDecision
  was: AccessDecision
}

/** One result as a line: thickness is how much gets through, gaps are what is hidden. */
function GraphLine({
  line: { level, was },
  from,
  to,
  index,
  count,
  spread,
  quiet,
  small,
  onSelect,
}: {
  line: Line
  from: Box
  to: Box
  index: number
  count: number
  spread: "from" | "to"
  quiet: boolean
  small: boolean
  onSelect: () => void
}) {
  const [a, b] = lineEnds(from, to, index, count, spread)
  const path = linePath(a, b)
  const changed = !sameLevel(level, was)
  const [x, y] = alongLine(a, b, small ? 0.2 : 0.18)
  return (
    <g
      data-line={level.see === 0 && level.act === 0 ? "closed" : "open"}
      className={cn(
        "cursor-pointer fill-none stroke-current",
        changed ? "text-confirm-foreground" : "text-foreground/80",
        quiet && !changed && "opacity-50"
      )}
      onClick={onSelect}
    >
      <path d={path} className="stroke-transparent" strokeWidth={20} />
      {changed && was.see > 0 ? (
        <path
          d={path}
          className="stroke-muted-foreground opacity-35"
          strokeWidth={lineWidth(was.see)}
        />
      ) : null}
      {level.see > 0 ? (
        <path
          d={path}
          strokeDasharray={lineGaps(level.hide.length)}
          style={{ strokeWidth: lineWidth(level.see) }}
          className="transition-[stroke-width] duration-200 motion-reduce:transition-none"
        />
      ) : level.act > 0 ? (
        <path d={path} strokeWidth={1.5} strokeDasharray="1 5" />
      ) : (
        <path
          d={`M${String(a[0])} ${String(a[1])}h${small ? "10" : "20"}m0 -7v14`}
          strokeWidth={3}
        />
      )}
      {level.act > 0 ? (
        // An arrow back: it may change something. The ring is the stop where it asks first.
        <g data-arrow={level.act} className="stroke-background" strokeWidth={2}>
          <path
            d={`M${String(x + 7)} ${String(y - 8)}l-13 8l13 8z`}
            className="fill-current"
          />
          {level.act === 1 ? (
            <circle
              cx={x + 17}
              cy={y}
              r={6}
              className="fill-background stroke-current"
            />
          ) : null}
        </g>
      ) : null}
    </g>
  )
}

/**
 * The dot at the end of a node, to drag a line from or to tap at both ends. Its target is beside
 * the node, so a finger that means the node never lands on it.
 */
function Port({
  at,
  before,
  armed,
  onPress,
}: {
  at: readonly [number, number]
  /** It is on the left side of its node. */
  before: boolean
  armed: boolean
  onPress: (event: React.PointerEvent) => void
}) {
  return (
    <span
      aria-hidden
      data-port
      onPointerDown={onPress}
      style={{
        left: before ? at[0] - PORT : at[0],
        top: at[1] - PORT / 2,
        width: PORT,
        height: PORT,
      }}
      className={cn(
        "absolute flex cursor-crosshair touch-none items-center",
        before ? "justify-end" : "justify-start",
        "after:size-3 after:rounded-full after:border-2 after:border-muted-foreground after:bg-card",
        "hover:after:border-confirm-foreground hover:after:bg-confirm-foreground",
        armed && "after:border-confirm-foreground after:bg-confirm-foreground"
      )}
    />
  )
}

type Drag = {
  node: string
  /** Where it began on the stage, and where the pointer is now once it has moved. */
  from: readonly [number, number]
  to?: readonly [number, number]
}

/**
 * The graph: things on the left, parties on the right, and a line for each result. Selecting a
 * party shows everything it can reach; selecting a thing shows everyone it can reach. Every node
 * is a button and says its result, so the drawing itself is hidden from a screen reader.
 */
export function AccessGraph({
  saved,
  draft,
  parties,
  selection,
  room,
  compact = false,
  onSelect,
  onConnect,
  onClosePair,
  onMore,
}: {
  saved: GateAccessRules
  draft: GateAccessRules
  parties: readonly AccessParty[]
  selection: AccessSelection
  /** How many groups and combinations it draws. */
  room: number
  compact?: boolean
  onSelect: (pick: Pick<AccessSelection, "thing" | "party" | "by">) => void
  /** Draws a line between the two, or opens the one that is there. */
  onConnect: (pair: AccessPair) => void
  onClosePair: (pair: AccessPair) => void
  onMore: () => void
}) {
  const stage = React.useRef<HTMLDivElement>(null)
  const figure = React.useRef<HTMLElement>(null)
  const rem = React.useRef<HTMLSpanElement>(null)
  const { width, scale } = useRoom(figure, rem)
  const caption = React.useId()
  const [armed, setArmed] = React.useState<string | null>(null)
  const [drag, setDrag] = React.useState<Drag | null>(null)
  const { by, thing, party, area } = selection

  // Worked out once for each change of the rules or the selection, not while a line is dragged.
  const { shown, rest } = React.useMemo(
    () => shownExtras(saved, draft, thing, room),
    [saved, draft, thing, room]
  )
  const things = React.useMemo(
    () =>
      [...ACCESS_AREAS.map(areaThing), ...shown].map((id) => ({
        id,
        name: nameOf(draft, id),
        Icon: iconOf(draft, id),
      })),
    [draft, shown]
  )
  const lines = React.useMemo(() => {
    const result = (pair: AccessPair): Line => {
      const place = placeOf(draft, pair.thing, area)
      return {
        pair,
        area: place.area,
        level: levelAt(draft, place, pair.party),
        was: levelAt(saved, place, pair.party),
      }
    }
    return by === "thing"
      ? parties.map((one) => result({ thing, party: one.id }))
      : things.map((one) => result({ thing: one.id, party }))
  }, [saved, draft, parties, things, by, thing, party, area])
  const layout = React.useMemo(
    () =>
      graphLayout({
        width,
        scale,
        areas: ACCESS_AREAS.map(areaThing),
        groups: rest > 0 ? [...shown, MORE] : shown,
        parties,
        compact,
      }),
    [width, scale, shown, rest, parties, compact]
  )
  const isParty = (node: string) => parties.some((one) => one.id === node)
  const lineAt = (node: string) =>
    lines.find((line) =>
      by === "thing" ? line.pair.party === node : line.pair.thing === node
    )

  /** Joins two ends when one is a thing and the other a party. */
  function join(a: string, b: string): boolean {
    if (isParty(a) === isParty(b)) return false
    setArmed(null)
    onConnect(isParty(a) ? { thing: b, party: a } : { thing: a, party: b })
    return true
  }

  /** Escape and Cancel put a line's waiting end away. */
  function disarm(event: React.KeyboardEvent) {
    if (event.key !== "Escape" || armed === null) return
    event.stopPropagation()
    setArmed(null)
  }

  function pick(node: string) {
    if (armed !== null && armed !== node && join(armed, node)) return
    setArmed(null)
    if (isParty(node))
      // The second press on a party asks what it gets everywhere.
      onSelect({
        thing,
        party: node,
        by: by === "party" || node === party ? "party" : "thing",
      })
    else
      onSelect({
        thing: node,
        party,
        by: by === "thing" && node === thing ? "party" : "thing",
      })
  }

  function keys(event: React.KeyboardEvent, node: string) {
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault()
      if (node === MORE) return
      onClosePair(
        isParty(node) ? { thing, party: node } : { thing: node, party }
      )
      return
    }
    const column = isParty(node) ? "party" : "thing"
    const nodes = (name: string) => [
      ...(stage.current?.querySelectorAll<HTMLElement>(
        `[data-column="${name}"]`
      ) ?? []),
    ]
    const own = nodes(column)
    const at = own.findIndex((element) => element === event.currentTarget)
    const pressed = (name: string) =>
      nodes(name).find(
        (element) => element.getAttribute("aria-pressed") === "true"
      ) ?? nodes(name)[0]
    const next =
      event.key === "ArrowDown"
        ? own[at + 1]
        : event.key === "ArrowUp"
          ? own[at - 1]
          : event.key === "ArrowRight" && column === "thing"
            ? pressed("party")
            : event.key === "ArrowLeft" && column === "party"
              ? pressed("thing")
              : undefined
    if (!event.key.startsWith("Arrow")) return
    event.preventDefault()
    next?.focus()
  }

  const point = (event: React.PointerEvent): readonly [number, number] => {
    const box = stage.current?.getBoundingClientRect()
    return [event.clientX - (box?.left ?? 0), event.clientY - (box?.top ?? 0)]
  }

  function drop(event: React.PointerEvent) {
    if (drag === null) return
    setDrag(null)
    if (drag.to === undefined) {
      // A tap, not a drag: this end waits for the other.
      if (armed === null || armed === drag.node || !join(armed, drag.node))
        setArmed(armed === drag.node ? null : drag.node)
      return
    }
    const under = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest("[data-node]")
      ?.getAttribute("data-node")
    if (under !== null && under !== undefined) join(drag.node, under)
  }

  function node(
    id: string,
    box: Box,
    options: { name: string; Icon: LucideIcon; column: "thing" | "party" }
  ) {
    const line = lineAt(id)
    const known = parties.find((one) => one.id === line?.pair.party)
    const text =
      line === undefined || known === undefined
        ? undefined
        : levelText(known, line.level, line.area)
    const on = id === thing || id === party
    const changed = line !== undefined && !sameLevel(line.level, line.was)
    const { name, Icon, column } = options
    return (
      <button
        key={id}
        type="button"
        data-node={id}
        data-column={column}
        aria-pressed={on}
        // One tab stop for each side; the arrow keys move along it.
        tabIndex={on ? 0 : -1}
        aria-label={[name, text, changed ? "changed" : undefined]
          .filter((part) => part !== undefined)
          .join(", ")}
        title={name}
        onClick={() => pick(id)}
        onKeyDown={(event) => keys(event, id)}
        style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
        className={cn(
          "absolute grid content-center items-center gap-x-2.5 border bg-card px-3 text-left text-sm leading-tight font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
          layout.small
            ? "grid-cols-[minmax(0,1fr)] px-2.5"
            : "grid-cols-[1rem_minmax(0,1fr)]",
          column === "party" ? "rounded-full px-4" : "rounded-xl",
          on
            ? "border-primary bg-primary text-primary-foreground"
            : "hover:bg-muted"
        )}
      >
        {layout.small ? null : (
          <Icon
            aria-hidden
            className={cn(
              "size-4",
              text !== undefined && "row-span-2",
              !on && "text-muted-foreground"
            )}
          />
        )}
        <span className="truncate">{name}</span>
        {text === undefined ? null : (
          <span
            className={cn(
              "truncate text-xs font-normal",
              layout.small ? "" : "col-start-2",
              on
                ? "text-primary-foreground/80"
                : changed
                  ? "text-confirm-foreground"
                  : "text-muted-foreground"
            )}
          >
            {text}
          </span>
        )}
      </button>
    )
  }

  const boxOf = (id: string): Box =>
    layout.boxes.get(id) ?? { x: 0, y: 0, w: 0, h: 0 }
  const more = layout.boxes.get(MORE)

  const asked = parties.find((one) => one.id === party)
  const question =
    by === "thing"
      ? `Who gets ${nameOf(draft, thing)}?`
      : asked?.reads === false
        ? `What may ${asked.name} do?`
        : `What does ${asked?.name ?? party} get?`

  return (
    <figure ref={figure} className="flex flex-col" aria-labelledby={caption}>
      <span ref={rem} aria-hidden className="h-0 w-4" />
      <figcaption
        className="flex min-h-11 flex-wrap items-center gap-x-3 px-4 text-sm font-medium @2xl/access:px-6"
        onKeyDown={disarm}
      >
        <span id={caption}>{question}</span>
        <span role="status" className="text-confirm-foreground">
          {armed === null
            ? ""
            : isParty(armed)
              ? "Now tap what it gets"
              : "Now tap who gets it"}
        </span>
        {armed === null ? null : (
          <Button
            variant="outline"
            size="sm"
            className="min-h-11"
            onClick={() => {
              setArmed(null)
              figure.current
                ?.querySelector<HTMLElement>(
                  `[data-node="${CSS.escape(armed)}"]`
                )
                ?.focus()
            }}
          >
            Cancel
          </Button>
        )}
      </figcaption>
      {width < LIST_WIDTH * scale ? (
        <div>
          <AccessList
            things={things}
            parties={parties}
            selection={selection}
            draft={draft}
            saved={saved}
            rest={rest}
            onSelect={onSelect}
            onMore={onMore}
          />
        </div>
      ) : (
        <div
          ref={stage}
          role="group"
          aria-label="Access graph"
          aria-description="Arrow keys move. Delete closes."
          style={{ height: layout.height }}
          className="relative overflow-hidden bg-[radial-gradient(var(--border)_1px,transparent_1px)] bg-size-[22px_22px]"
          onPointerMove={(event) => {
            if (drag === null) return
            const to = point(event)
            if (
              drag.to !== undefined ||
              Math.hypot(to[0] - drag.from[0], to[1] - drag.from[1]) >
                DRAG_FROM_PX
            )
              setDrag({ ...drag, to })
          }}
          onPointerUp={drop}
          onPointerCancel={() => setDrag(null)}
          onPointerLeave={() => setDrag(null)}
          onKeyDown={disarm}
        >
          <svg
            aria-hidden
            className="absolute inset-0 size-full"
            strokeLinecap="butt"
          >
            {layout.fence === undefined ? null : (
              <path
                d={layout.fence}
                className="fill-none stroke-muted-foreground"
                strokeWidth={1.5}
                strokeDasharray="1 6"
                strokeLinecap="round"
              />
            )}
            {lines.map((line, index) => (
              <GraphLine
                key={`${line.pair.thing} ${line.pair.party}`}
                line={line}
                from={boxOf(line.pair.thing)}
                to={boxOf(line.pair.party)}
                index={index}
                count={lines.length}
                spread={by === "thing" ? "from" : "to"}
                quiet={line.pair.thing !== thing || line.pair.party !== party}
                small={layout.small}
                onSelect={() => onSelect({ ...line.pair, by })}
              />
            ))}
            {drag?.to === undefined ? null : (
              <path
                d={`M${drag.from.join(" ")}L${drag.to.join(" ")}`}
                className="fill-none stroke-confirm-foreground"
                strokeWidth={4}
              />
            )}
          </svg>
          {layout.headings.map((heading) => (
            <span
              key={heading.text}
              aria-hidden
              style={{ left: heading.x, top: heading.y }}
              className="absolute bg-background pr-1.5 text-xs leading-5 text-muted-foreground"
            >
              {heading.text}
            </span>
          ))}
          {things.map(({ id, name, Icon }) =>
            node(id, boxOf(id), { name, Icon, column: "thing" })
          )}
          {more === undefined ? null : (
            <button
              type="button"
              data-column="thing"
              tabIndex={-1}
              onClick={onMore}
              onKeyDown={(event) => keys(event, MORE)}
              style={{
                left: more.x,
                top: more.y,
                width: more.w,
                height: more.h,
              }}
              className="absolute flex items-center gap-2.5 rounded-xl border border-dashed bg-card px-3 text-sm text-muted-foreground outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              {layout.small ? null : <List aria-hidden className="size-4" />}
              {rest} more
            </button>
          )}
          {parties.map((one) =>
            node(one.id, boxOf(one.id), {
              name: one.name,
              Icon: one.zone === "mac" ? Laptop : Bot,
              column: "party",
            })
          )}
          {[...things, ...parties].map(({ id }) => {
            const box = boxOf(id)
            const at = [
              isParty(id) ? box.x : box.x + box.w,
              box.y + box.h / 2,
            ] as const
            return (
              <Port
                key={id}
                at={at}
                before={isParty(id)}
                armed={armed === id}
                onPress={(event) => {
                  event.preventDefault()
                  setDrag({ node: id, from: at })
                }}
              />
            )
          })}
        </div>
      )}
    </figure>
  )
}
