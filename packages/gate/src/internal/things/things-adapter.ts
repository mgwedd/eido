import type {
  GateThingsAreaList,
  GateThingsProjectItem,
  GateThingsProjectList,
  GateThingsTagList,
  GateThingsTodoItem,
  GateThingsTodoList,
} from "@eido/schemas"
import type { ConnectorProbe } from "../connector-connect"
import type { ThingsScriptRunner } from "./runner"
import {
  ThingsError,
  isWholeProjectRow,
  isWholeTodoRow,
  parseAreaList,
  parseProjectList,
  parseProjectRow,
  parseTagList,
  parseTodoList,
  parseTodoRow,
  runThingsScript,
} from "./runner"

export interface ThingsReads {
  listTodos(listName: string): Promise<GateThingsTodoList>
  listByDeadline(daysAhead: number): Promise<GateThingsTodoList>
  getItem(
    id: string
  ): Promise<GateThingsTodoItem | GateThingsProjectItem | null>
  listProjects(area?: string): Promise<GateThingsProjectList>
  listAreas(): Promise<GateThingsAreaList>
  listTags(): Promise<GateThingsTagList>
}

/** `onTodo` hears each to-do Things was asked for by id. One whose row is not whole is not found. */
export function createThingsReads(
  runner: ThingsScriptRunner = runThingsScript,
  onTodo?: (todo: GateThingsTodoItem) => void
): ThingsReads {
  return {
    listTodos: async (listName: string): Promise<GateThingsTodoList> => {
      const raw = await runner("list-todos", [listName])
      return parseTodoList(raw)
    },
    listByDeadline: async (daysAhead: number): Promise<GateThingsTodoList> => {
      const raw = await runner("list-deadline", [String(daysAhead)])
      return parseTodoList(raw)
    },
    getItem: async (
      id: string
    ): Promise<GateThingsTodoItem | GateThingsProjectItem | null> => {
      const todoRaw = (await runner("get-todo", [id])).trim()
      if (isWholeTodoRow(todoRaw)) {
        const item = parseTodoRow(todoRaw)
        if (item.id === id) {
          onTodo?.(item)
          return item
        }
      }
      const projectRaw = (await runner("get-project", [id])).trim()
      if (isWholeProjectRow(projectRaw)) {
        const proj = parseProjectRow(projectRaw)
        if (proj.id === id) return proj
      }
      return null
    },
    listProjects: async (area?: string): Promise<GateThingsProjectList> => {
      const raw = await runner("list-projects", [area ?? ""])
      return parseProjectList(raw)
    },
    listAreas: async (): Promise<GateThingsAreaList> => {
      const raw = await runner("list-areas", [])
      return parseAreaList(raw)
    },
    listTags: async (): Promise<GateThingsTagList> => {
      const raw = await runner("list-tags", [])
      return parseTagList(raw)
    },
  }
}

/**
 * Explicit owner reconnect (#1021): one read of the areas list, which needs Eido's Automation
 * access to Things and writes nothing. The outcome is bounded: Things content never leaves
 * the probe, and only a refused Automation permission counts as `auth_failed`, so only that
 * lets the check re-enable a connector the gate disabled for it. A Things that did not answer in
 * time, or is not open, is named as such.
 */
export function thingsProbe(
  reads: Pick<ThingsReads, "listAreas">
): ConnectorProbe {
  return async () => {
    try {
      await reads.listAreas()
      return "ok"
    } catch (error) {
      if (!(error instanceof ThingsError)) return "unavailable"
      if (error.code === "automation_denied") return "auth_failed"
      return error.reason === "timeout" || error.reason === "not_open"
        ? error.reason
        : "unavailable"
    }
  }
}
