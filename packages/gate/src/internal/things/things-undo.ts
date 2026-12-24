import { validateThingsRestore } from "@eido/schemas"
import type { GateNotPutBack, Intent, ThingsRestore } from "@eido/schemas"
import { sentNothing } from "../session-bridge/client"
import { FIELD_SEPARATOR } from "./runner"
import type { ThingsScriptRunner } from "./runner"

// Undo for changes to Things. What an item held before a change is stored with it, field by field.
// An undo reads the item again and puts back each field that still reads as eido left it, however
// much of the rest has changed since, and names the ones it leaves. A change that would replace the
// owner's words is not made while what stood there cannot be kept.

/**
 * What `read-item-state.applescript` prints for one item. `expected` is the part that does not move
 * with the clock, verbatim: `restore-item.applescript` builds it again and writes only if it is
 * what the gate read a moment before.
 */
export type ItemState = {
  readonly today: string
  readonly inToday: boolean
  readonly inAnytime: boolean
  readonly openTwin: boolean
  readonly expected: string
  readonly type: string
  readonly id: string
  readonly status: string
  readonly name: string
  readonly notes: string
  readonly tags: string
  readonly due: string
  readonly activation: string
  readonly projectId: string
  readonly areaId: string
  readonly inbox: boolean
  readonly someday: boolean
  readonly trashed: boolean
  readonly modified: string
  readonly childCount: string
}

const VOLATILE_CELLS = 4
const CELLS = 20

/** Undefined for anything but the script's exact shape, a value holding the separator included. */
export function parseItemState(output: string): ItemState | undefined {
  const cells = output.replace(/\n$/, "").split(FIELD_SEPARATOR)
  if (cells.length !== CELLS || cells.at(-1) !== "end") return undefined
  const [
    today = "",
    inToday,
    inAnytime,
    openTwin,
    type = "",
    id = "",
    status = "",
    name = "",
    notes = "",
    tags = "",
    due = "",
    activation = "",
    projectId = "",
    areaId = "",
    inbox,
    someday,
    trashed,
    modified = "",
    childCount = "",
  ] = cells
  return {
    today,
    inToday: inToday === "1",
    inAnytime: inAnytime === "1",
    openTwin: openTwin === "1",
    expected: cells.slice(VOLATILE_CELLS).join(FIELD_SEPARATOR),
    type,
    id,
    status,
    name,
    notes,
    tags,
    due,
    activation,
    projectId,
    areaId,
    inbox: inbox === "1",
    someday: someday === "1",
    trashed: trashed === "1",
    modified,
    childCount,
  }
}

/** The state an `expected` stands for. What moves with the clock reads as absent. */
const stateFrom = (expected: string): ItemState | undefined =>
  parseItemState(
    [...Array<string>(VOLATILE_CELLS).fill(""), expected].join(FIELD_SEPARATOR)
  )

const flag = (value: boolean): string => (value ? "1" : "0")

/** `expected` for a state, in the order the scripts print it. */
const expectedOf = (state: Omit<ItemState, "expected">): string =>
  [
    state.type,
    state.id,
    state.status,
    state.name,
    state.notes,
    state.tags,
    state.due,
    state.activation,
    state.projectId,
    state.areaId,
    flag(state.inbox),
    flag(state.someday),
    flag(state.trashed),
    state.modified,
    state.childCount,
    "end",
  ].join(FIELD_SEPARATOR)

/**
 * The item's state, or undefined when it cannot be read: a bridge that does not know the script,
 * a missing item, a timeout. Before a write, a bridge that was not reached stops it (`writing`), so
 * that it can run once the bridge is back.
 */
export async function readItemState(
  runner: ThingsScriptRunner,
  id: string,
  writing = false
): Promise<ItemState | undefined> {
  try {
    return parseItemState(await runner("read-item-state", [id]))
  } catch (error) {
    if (writing && sentNothing(error)) throw error
    return undefined
  }
}

type Changes = Partial<
  Pick<
    ThingsRestore,
    | "status"
    | "title"
    | "notes"
    | "tags"
    | "deadline"
    | "placement"
    | "container"
    | "lost"
  >
>

const tagSet = (tags: readonly string[]): string =>
  JSON.stringify(
    tags
      .map((tag) => tag.trim())
      .filter(Boolean)
      .sort()
  )

const DAY = /^\d{4}-\d{2}-\d{2}$/

function dayAfter(day: string): string {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + 1)
  return date.toISOString().slice(0, 10)
}

/**
 * Where an item sat, as a script can put it back there, and what of that it cannot. Today comes back
 * as Today: AppleScript cannot tell it from This Evening. A day comes back without its time.
 */
export function placementOf(
  state: ItemState
): Pick<Changes, "placement" | "lost"> {
  const [day = "", time] = state.activation.split("T")
  const placement = state.inToday
    ? "today"
    : state.activation !== ""
      ? DAY.test(day) && day > state.today
        ? day
        : undefined
      : state.inbox
        ? "inbox"
        : state.someday
          ? "someday"
          : state.inAnytime
            ? "anytime"
            : undefined
  if (placement === undefined) return { lost: ["place"] }
  return { placement, ...(time === undefined ? {} : { lost: ["time"] }) }
}

/** Whether the item is where `when` asked for it. */
function scheduledAs(state: ItemState, when: string): boolean {
  if (when === "today") return state.inToday
  if (when === "someday")
    return (
      state.activation === "" &&
      !state.inToday &&
      !state.inAnytime &&
      !state.inbox
    )
  const day = when === "tomorrow" ? dayAfter(state.today) : when
  return state.activation.slice(0, 10) === day
}

type FieldChange = Extract<
  Intent,
  { kind: "things.update_todo" | "things.schedule_todo" }
>
type UpdateArgs = Extract<Intent, { kind: "things.update_todo" }>["args"]

/** The most of one text an undo can hold (`things-restore.schema.json`). */
const TEXT_MOST = 20_000

const sameText = (a: string, b: string): boolean => {
  const plain = (text: string) =>
    text.replace(/\r\n?/g, "\n").trim().normalize("NFC")
  return plain(a) === plain(b)
}

/** The item as a change asked for it to be, for when it cannot be read after the change. */
function asAsked(intent: FieldChange, before: ItemState): ItemState {
  const args: UpdateArgs = intent.args
  const { title, notes, tags, deadline, when, list, project, area } = args
  const listed = (name: string) => ({
    activation: name === "Today" ? before.today : "",
    inToday: name === "Today",
    inbox: name === "Inbox",
    someday: name === "Someday",
  })
  const state = {
    ...before,
    ...(title === undefined ? {} : { name: title }),
    ...(notes === undefined ? {} : { notes }),
    ...(tags === undefined ? {} : { tags: tags.join(", ") }),
    ...(deadline === undefined
      ? {}
      : { due: deadline === "clear" ? "" : deadline }),
    ...(when === undefined
      ? {}
      : when === "someday"
        ? { ...listed("Someday"), inAnytime: false }
        : {
            inbox: false,
            someday: false,
            inToday: when === "today",
            activation:
              when === "today"
                ? before.today
                : when === "tomorrow"
                  ? dayAfter(before.today)
                  : when,
          }),
    ...(project === undefined
      ? {}
      : { projectId: project, areaId: "", inbox: false }),
    ...(area === undefined
      ? {}
      : { areaId: area, projectId: "", inbox: false }),
    ...(list === undefined ? {} : listed(list)),
  }
  return { ...state, expected: expectedOf(state) }
}

/**
 * The item as this change left it. A text that reads as something else than what was asked was
 * changed by someone else before it was read, so it is not eido's, and no undo takes it away.
 */
function asLeft(intent: FieldChange, after: ItemState): ItemState {
  const { title, notes, tags }: UpdateArgs = intent.args
  const state = {
    ...after,
    ...(title === undefined || sameText(after.name, title)
      ? {}
      : { name: title }),
    ...(notes === undefined || sameText(after.notes, notes) ? {} : { notes }),
    ...(tags === undefined || tagSet(after.tags.split(",")) === tagSet(tags)
      ? {}
      : { tags: tags.join(", ") }),
  }
  return { ...state, expected: expectedOf(state) }
}

/**
 * What an update or schedule changed, as the values to put back. Only a field the change named and
 * that now differs is included. What no script can put back is named in `lost`.
 */
function changedFields(
  intent: FieldChange,
  before: ItemState,
  after: ItemState
): Changes {
  const {
    title,
    notes,
    tags,
    deadline,
    when,
    list,
    project,
    area,
  }: UpdateArgs = intent.args
  const moved =
    [when, list, project, area].some((value) => value !== undefined) &&
    (before.activation !== after.activation ||
      before.inbox !== after.inbox ||
      before.someday !== after.someday)
  // A finished to-do has no day, and one that is not where it was asked to go was moved by others.
  const place = !moved
    ? {}
    : before.status === "open" &&
        after.status === "open" &&
        (when === undefined || scheduledAs(after, when))
      ? placementOf(before)
      : { lost: ["place" as const] }
  return {
    ...(title !== undefined && before.name !== after.name
      ? { title: before.name }
      : {}),
    ...(notes !== undefined && before.notes !== after.notes
      ? { notes: before.notes }
      : {}),
    ...(tags !== undefined &&
    tagSet(before.tags.split(",")) !== tagSet(after.tags.split(","))
      ? { tags: before.tags }
      : {}),
    ...(deadline !== undefined && before.due !== after.due
      ? { deadline: before.due }
      : {}),
    ...place,
    ...([when, list, project, area].some((value) => value !== undefined) &&
    (before.projectId !== after.projectId || before.areaId !== after.areaId)
      ? {
          container:
            before.projectId !== ""
              ? `project:${before.projectId}`
              : before.areaId !== ""
                ? `area:${before.areaId}`
                : "none",
        }
      : {}),
  }
}

/** Whether a change would replace words of the owner's, which an undo must then be able to keep. */
const replacesText = (intent: Intent): boolean =>
  intent.kind === "things.update_todo" &&
  (["title", "notes", "tags"] as const).some(
    (field) => intent.args[field] !== undefined
  )

/** Whether this change may be made, with what the item holds now: its undo has to hold the words. */
export const keepsText = (
  intent: Intent,
  before: ItemState | undefined
): boolean =>
  !replacesText(intent) ||
  (before !== undefined &&
    [before.name, before.notes, before.tags].every(
      (text) => text.length <= TEXT_MOST
    ))

function changesFor(
  intent: Intent,
  before: ItemState | undefined,
  after: ItemState
): Changes | undefined {
  switch (intent.kind) {
    case "things.add_todo":
    case "things.add_project":
      // Undo cancels what was just made, while it is still as made.
      return after.type ===
        (intent.kind === "things.add_project" ? "project" : "todo") &&
        after.status === "open" &&
        after.name === (intent.args.title ?? "") &&
        (intent.kind === "things.add_todo" || after.childCount === "0")
        ? { status: "canceled" }
        : undefined
    case "things.complete_todo":
    case "things.cancel_todo":
      // A repeating to-do has already made its next copy, which reopening would double.
      return before !== undefined &&
        before.type === "todo" &&
        before.status === "open" &&
        !before.trashed &&
        after.status ===
          (intent.kind === "things.complete_todo" ? "completed" : "canceled") &&
        !after.openTwin
        ? { status: "open" }
        : undefined
    case "things.update_todo":
    case "things.schedule_todo":
      return before === undefined
        ? undefined
        : changedFields(intent, before, after)
    default:
      return undefined
  }
}

/**
 * The inverse of one executed change to item `id`, from what the item held before and holds now, or
 * was asked to hold when it cannot be read. Undefined when there is nothing to put back. A write
 * that ran nothing (a repeat answered from the bridge's journal) changes nothing between the two
 * reads, so what an earlier attempt wrote is never taken as the prior state.
 */
export function restoreFor(
  intent: Intent,
  id: string,
  before: ItemState | undefined,
  read: ItemState | undefined
): ThingsRestore | undefined {
  const fields =
    intent.kind === "things.update_todo" ||
    intent.kind === "things.schedule_todo"
  const after = !fields
    ? read
    : read !== undefined
      ? asLeft(intent, read)
      : before === undefined
        ? undefined
        : asAsked(intent, before)
  if (after?.id !== id || (before !== undefined && before.id !== id))
    return undefined
  const changes = changesFor(intent, before, after)
  if (
    changes === undefined ||
    Object.keys(changes).every((field) => field === "lost")
  )
    return undefined
  const checked = validateThingsRestore({
    op: "things.restore",
    for: intent.kind,
    id,
    expected: after.expected,
    ...changes,
  })
  return checked.ok ? checked.value : undefined
}

export type NotPutBack = GateNotPutBack["field"]

const NAMED = {
  title: "title",
  notes: "notes",
  tags: "tags",
  deadline: "deadline",
  placement: "place",
  container: "project",
  status: "status",
} as const satisfies Partial<Record<keyof Changes, NotPutBack>>
const PARTS = Object.keys(NAMED).filter(
  (part): part is keyof typeof NAMED => part in NAMED
)

/** Everything an undo would put back, by name, and what it cannot. */
export const partsOf = (restore: ThingsRestore): NotPutBack[] => [
  ...PARTS.filter((part) => restore[part] !== undefined).map(
    (part) => NAMED[part]
  ),
  ...(restore.lost ?? []),
]

/**
 * The part of an undo that the item, as it is now, still allows, and the fields that are left as
 * they are. `put` is undefined when nothing is left to put back.
 */
export function stillEidos(
  restore: ThingsRestore,
  now: ItemState
): { put: ThingsRestore | undefined; kept: NotPutBack[] } {
  const { op, for: kind, id } = restore
  const left = stateFrom(restore.expected)
  const adds = kind === "things.add_todo" || kind === "things.add_project"
  const open = now.status === "open" && !now.trashed
  // Undoing an addition cancels the item, so it has to be as eido made it in every respect.
  const holds = {
    status: adds
      ? now.expected === restore.expected
      : now.status === left?.status && !now.trashed,
    title: now.name === left?.name,
    notes: now.notes === left?.notes,
    tags: tagSet(now.tags.split(",")) === tagSet((left?.tags ?? "").split(",")),
    deadline: now.due === left?.due,
    placement:
      open &&
      now.activation === left?.activation &&
      now.inbox === left.inbox &&
      now.someday === left.someday,
    container:
      !now.trashed &&
      now.projectId === left?.projectId &&
      now.areaId === left.areaId,
  }
  const put: Changes = {}
  const take = <Part extends keyof typeof NAMED>(part: Part) => {
    if (left !== undefined && holds[part] && restore[part] !== undefined)
      put[part] = restore[part]
  }
  PARTS.forEach(take)
  if (put.placement === "today") put.placement = now.today
  const back = PARTS.filter((part) => put[part] !== undefined)
  return {
    put:
      back.length === 0
        ? undefined
        : { op, for: kind, id, expected: now.expected, ...put },
    kept: partsOf(restore).filter(
      (name) => !back.some((part) => NAMED[part] === name)
    ),
  }
}

const TEXTS = ["title", "notes", "tags", "deadline"] as const

/** What an item was called when it was changed, from the state kept for its undo. */
export function titleKept(inverse: unknown): string | undefined {
  const restore = validateThingsRestore(inverse)
  return restore.ok ? stateFrom(restore.value.expected)?.name : undefined
}

/** What stood in the parts an undo left, for the owner to read. `parts` is as `partsOf` names them. */
export function heldBefore(
  stored: unknown,
  parts: readonly unknown[]
): GateNotPutBack[] {
  const restore = validateThingsRestore(stored)
  if (!restore.ok) return []
  return partsOf(restore.value).flatMap((field) => {
    if (!parts.includes(field)) return []
    const text = TEXTS.find((one) => one === field)
    const before = text === undefined ? undefined : restore.value[text]
    return [{ field, ...(before === undefined ? {} : { before }) }]
  })
}

/** `restore-item`'s argv. A text field is empty to keep it, or "=" followed by its old value. */
export function restoreArgv(restore: ThingsRestore): string[] {
  const set = (value: string | undefined): string =>
    value === undefined ? "" : `=${value}`
  return [
    restore.id,
    restore.expected,
    restore.status ?? "",
    set(restore.title),
    set(restore.notes),
    set(restore.tags),
    set(restore.deadline),
    restore.placement ?? "",
    restore.container ?? "",
  ]
}
