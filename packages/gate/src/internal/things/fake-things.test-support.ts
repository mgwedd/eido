/**
 * A stand-in for the Things scripts over an in-memory database. It keeps the scripts' argv and
 * output contract, so the gate's side of undo can be tested; it says nothing about how Things
 * itself behaves.
 */
import { FIELD_SEPARATOR } from "./runner"
import type { ThingsScriptRunner } from "./runner"

export type FakeItem = {
  type: "todo" | "project"
  status: "open" | "completed" | "canceled"
  name: string
  notes: string
  tags: string
  due: string
  activation: string
  projectId: string
  areaId: string
  inbox: boolean
  someday: boolean
  today: boolean
  trashed: boolean
  modified: number
}

export const TODAY = "2026-12-01"
export const ITEM_ID = "Ab3dEf6HjKm9PqRs2TuVwX"
export const PROJECT_ID = "Pr0jectIdAbCdEfGhIjKlM"
export const AREA_ID = "Ar3aIdAbCdEfGhIjKlMnOp"

export function fakeItem(fields: Partial<FakeItem> = {}): FakeItem {
  return {
    type: "todo",
    status: "open",
    name: "Old title",
    notes: "Old notes",
    tags: "",
    due: "",
    activation: "",
    projectId: "",
    areaId: "",
    inbox: false,
    someday: false,
    today: false,
    trashed: false,
    modified: 1,
    ...fields,
  }
}

export function fakeThings(items: Record<string, FakeItem> = {}) {
  const store = new Map(Object.entries(items))
  const calls: { script: string; argv: readonly string[]; key?: string }[] = []

  const item = (id: string): FakeItem => {
    const found = store.get(id)
    if (found === undefined) throw new Error("no such item")
    return found
  }
  const touch = (id: string, fields: Partial<FakeItem>): string => {
    const found = item(id)
    Object.assign(found, fields, { modified: found.modified + 1 })
    return id
  }
  const flag = (value: boolean) => (value ? "1" : "0")
  const twin = (id: string) =>
    [...store].some(
      ([other, row]) =>
        other !== id && row.status === "open" && row.name === item(id).name
    )
  const stateOf = (id: string): string => {
    const row = item(id)
    return [
      row.type,
      id,
      row.status,
      row.name,
      row.notes,
      row.tags,
      row.due,
      row.activation,
      row.projectId,
      row.areaId,
      flag(row.inbox),
      flag(row.someday),
      flag(row.trashed),
      String(row.modified),
      "0",
      "end",
    ].join(FIELD_SEPARATOR)
  }
  const anytime = (row: FakeItem) => !row.inbox && !row.someday

  function placeAt(placement: string): Partial<FakeItem> {
    const nowhere = {
      inbox: false,
      someday: false,
      today: false,
      activation: "",
    }
    if (placement === "inbox") return { ...nowhere, inbox: true }
    if (placement === "someday") return { ...nowhere, someday: true }
    if (placement === "anytime") return nowhere
    if (placement === "today" || placement === TODAY)
      return { ...nowhere, today: true, activation: TODAY }
    return {
      ...nowhere,
      activation: placement === "tomorrow" ? "2026-12-02" : placement,
    }
  }

  function restore(argv: readonly string[]): string {
    const [
      id = "",
      expected,
      status,
      title = "",
      notes = "",
      tags = "",
      due = "",
      placement,
      container,
    ] = argv
    if (argv.length !== 9) throw new Error("restore-item needs nine arguments")
    if (!store.has(id) || stateOf(id) !== expected) return "eido:item_changed"
    if (status === "open" && twin(id)) return "eido:item_changed"
    const fields: Partial<FakeItem> = placement ? placeAt(placement) : {}
    if (container === "none")
      Object.assign(fields, { projectId: "", areaId: "" })
    if (container?.startsWith("project:"))
      Object.assign(fields, { projectId: container.slice(8), areaId: "" })
    if (container?.startsWith("area:"))
      Object.assign(fields, { areaId: container.slice(5), projectId: "" })
    if (title) fields.name = title.slice(1)
    if (notes) fields.notes = notes.slice(1)
    if (tags) fields.tags = tags.slice(1)
    if (due) fields.due = due.slice(1)
    if (status === "open" || status === "canceled") fields.status = status
    return touch(id, fields)
  }

  function add(id: string, fields: Partial<FakeItem>): string {
    store.set(id, fakeItem(fields))
    return id
  }

  const scripts: Record<string, (argv: readonly string[]) => string> = {
    "read-item-state": ([id = ""]) => {
      const row = item(id)
      return `${[TODAY, flag(row.today), flag(anytime(row) && !row.activation), flag(twin(id)), stateOf(id)].join(FIELD_SEPARATOR)}\n`
    },
    "restore-item": restore,
    "complete-todo": ([id = ""]) => touch(id, { status: "completed" }),
    "cancel-todo": ([id = ""]) => touch(id, { status: "canceled" }),
    "schedule-todo": ([id = "", when = ""]) => touch(id, placeAt(when)),
    "add-todo": ([title = "", notes = ""]) =>
      add(ITEM_ID, { name: title, notes, inbox: true }),
    "add-project": ([title = "", notes = ""]) =>
      add(PROJECT_ID, { type: "project", name: title, notes }),
    "update-todo": (argv) => {
      const [id = "", title, notes, when, due, tags, , project, area] = argv
      const given = (value: string | undefined): value is string =>
        value !== "__EIDO_KEEP__" && value !== undefined
      const fields: Partial<FakeItem> = given(when) ? placeAt(when) : {}
      if (given(title)) fields.name = title
      if (given(notes)) fields.notes = notes
      if (given(tags)) fields.tags = tags.split(",").join(", ")
      if (given(due)) fields.due = due === "clear" ? "" : due
      if (given(project))
        Object.assign(fields, { projectId: project, areaId: "", inbox: false })
      if (given(area))
        Object.assign(fields, { areaId: area, projectId: "", inbox: false })
      return touch(id, fields)
    },
  }

  const run: ThingsScriptRunner = (script, argv = [], options) => {
    calls.push({ script, argv, key: options?.idempotencyKey })
    const found = scripts[script]
    if (found === undefined) return Promise.reject(new Error("unknown script"))
    try {
      return Promise.resolve(found(argv))
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error("failed")
      )
    }
  }

  return {
    run,
    calls,
    item,
    touch,
    store,
    scripts: () => calls.map((call) => call.script),
  }
}

/** A runner as a bridge built before the read script sees it: the read is refused. */
export function withoutReads(
  run: ThingsScriptRunner,
  refusal: Error = new Error("unknown_script")
): ThingsScriptRunner {
  return (script, argv, options) =>
    script === "read-item-state"
      ? Promise.reject(refusal)
      : run(script, argv, options)
}

/** A runner whose every item reads as this one, whatever its id. */
export function withState(
  run: ThingsScriptRunner,
  fields: Partial<FakeItem> = {}
): ThingsScriptRunner {
  return (script, argv, options) => {
    const [id = ""] = argv ?? []
    return script === "read-item-state"
      ? fakeThings({ [id]: fakeItem(fields) }).run(script, [id])
      : run(script, argv, options)
  }
}
