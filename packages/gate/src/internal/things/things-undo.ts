import { validateThingsRestore } from "@eido/schemas"
import type { Intent, ThingsRestore } from "@eido/schemas"
import { FIELD_SEPARATOR } from "./runner"
import type { ThingsScriptRunner } from "./runner"

/**
 * What `read-item-state.applescript` prints for one item. `expected` is the part an undo depends
 * on, verbatim: `restore-item.applescript` builds it again and writes only if it is the same. The
 * fields before it change with the clock, so they are not part of it.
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
    ,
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
    childCount,
  }
}

/**
 * The item's state, or undefined when it cannot be read: a bridge that does not know the script,
 * a missing item, a timeout. The change then runs with no undo recorded; a read never stops it.
 */
export async function readItemState(
  runner: ThingsScriptRunner,
  id: string
): Promise<ItemState | undefined> {
  try {
    return parseItemState(await runner("read-item-state", [id]))
  } catch {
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
 * Where an item sat, when a script can put it back there. Undefined for Today, which AppleScript
 * cannot tell from This Evening, for a past day or a day with a time, and for anywhere unclear.
 */
export function placementOf(state: ItemState): string | undefined {
  if (state.inToday) return undefined
  if (state.activation !== "")
    return DAY.test(state.activation) && state.activation > state.today
      ? state.activation
      : undefined
  if (state.inbox) return "inbox"
  if (state.someday) return "someday"
  return state.inAnytime ? "anytime" : undefined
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

const BUILT_IN_LISTS = ["Inbox", "Today", "Anytime", "Someday"]

/**
 * What an update or schedule changed, as the values to put back. Only a field the change named and
 * that now differs is included. Undefined when any such field cannot be put back faithfully, so a
 * partial undo is never offered.
 */
function changedFields(
  intent: Extract<
    Intent,
    { kind: "things.update_todo" | "things.schedule_todo" }
  >,
  before: ItemState,
  after: ItemState
): Changes | undefined {
  const changes: Changes = {}
  const args: Extract<Intent, { kind: "things.update_todo" }>["args"] =
    intent.args
  const { title, notes, tags, deadline, when, list, project, area } = args
  if (list !== undefined && !BUILT_IN_LISTS.includes(list)) return undefined
  if (title !== undefined && before.name !== after.name) {
    if (after.name !== title) return undefined
    changes.title = before.name
  }
  if (notes !== undefined && before.notes !== after.notes) {
    if (after.notes !== notes) return undefined
    changes.notes = before.notes
  }
  if (
    tags !== undefined &&
    tagSet(before.tags.split(",")) !== tagSet(after.tags.split(","))
  ) {
    if (tagSet(after.tags.split(",")) !== tagSet(tags)) return undefined
    changes.tags = before.tags
  }
  if (deadline !== undefined && before.due !== after.due) {
    if (after.due !== (deadline === "clear" ? "" : deadline)) return undefined
    changes.deadline = before.due
  }
  if ([when, list, project, area].every((value) => value === undefined))
    return changes
  if (
    before.activation !== after.activation ||
    before.inbox !== after.inbox ||
    before.someday !== after.someday
  ) {
    const placement = placementOf(before)
    if (
      placement === undefined ||
      before.status !== "open" ||
      after.status !== "open" ||
      (when !== undefined && !scheduledAs(after, when))
    )
      return undefined
    changes.placement = placement
  }
  if (before.projectId !== after.projectId || before.areaId !== after.areaId) {
    changes.container =
      before.projectId !== ""
        ? `project:${before.projectId}`
        : before.areaId !== ""
          ? `area:${before.areaId}`
          : "none"
  }
  return changes
}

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
 * The inverse of one executed change to item `id`, from what the item held before and holds now.
 * Undefined when there is nothing to put back or it cannot be put back faithfully. A write that
 * ran nothing (a repeat answered from the bridge's journal) changes nothing between the two
 * reads, so what an earlier attempt wrote is never taken as the prior state.
 */
export function restoreFor(
  intent: Intent,
  id: string,
  before: ItemState | undefined,
  after: ItemState
): ThingsRestore | undefined {
  if (after.id !== id || (before !== undefined && before.id !== id))
    return undefined
  const changes = changesFor(intent, before, after)
  if (changes === undefined || Object.keys(changes).length === 0)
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
