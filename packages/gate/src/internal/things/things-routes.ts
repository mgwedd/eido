import type { DatabaseSync } from "node:sqlite"
import type { GateAuditActor, GateReadOutcome } from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import {
  beginConnectorRead,
  disableConnectorAfterAuthFailure,
  markConnectorSessionUnavailable,
  recordConnectorReadFailure,
  recordConnectorReadSuccess,
  releaseConnectorProbe,
} from "../connector-health"
import type { ThingsReads } from "./things-adapter"
import { ThingsError } from "./runner"
import type { ThingsFailure } from "./runner"

export const THINGS_CONNECTOR = "things"

const LIST_ROUTE = /^\/things\/lists\/([^/?]+)$/
const ITEM_ROUTE = /^\/things\/items\/([^/?]+)$/
const PROJECTS_PATH = "/things/projects"
const AREAS_PATH = "/things/areas"
const TAGS_PATH = "/things/tags"

type ThingsReadAction = "lists" | "items" | "projects" | "areas" | "tags"

function audit(
  db: DatabaseSync,
  actor: GateAuditActor,
  action: ThingsReadAction,
  outcome: GateReadOutcome | undefined,
  counts: Readonly<Record<string, number>>
): void {
  append(db, {
    actor,
    action:
      outcome === undefined
        ? `things.read.${action}`
        : `things.read.${action}.${outcome}`,
    target: THINGS_CONNECTOR,
    detailHash: payloadHash(counts),
  })
}

/** What whoever asked is told, the assistant included: why, and what to do next. */
const FAILURE_WORDS: Readonly<Record<ThingsFailure, string>> = {
  timeout:
    "Things did not answer in time. Nothing was read or changed. A long list can take it a while, so try again in a few minutes",
  not_open:
    "Things is not open on the Mac, so nothing was read. Open Things there, then try again",
  busy: "Things is still answering an earlier read, so this one was not started. Try again in a minute",
}

function handleFailure(
  db: DatabaseSync,
  actor: GateAuditActor,
  action: ThingsReadAction,
  error: unknown
): Reply {
  const code = error instanceof ThingsError ? error.code : "things_unavailable"
  const reason = error instanceof ThingsError ? error.reason : undefined
  const message =
    code === "automation_denied"
      ? "macOS does not let Eido use Things. The owner can allow it on the Mac, in System Settings > Privacy & Security > Automation"
      : code === "session_unavailable"
        ? "The owner's session is unavailable"
        : reason === undefined
          ? "Things is unavailable"
          : FAILURE_WORDS[reason]
  audit(db, actor, action, `failed.${code}`, {})
  return apiError(502, code, message)
}

/** `actor` is who asked: core and the assistant, or the gate itself for a waiting proposal. */
export async function thingsRoute(
  request: GateRequest,
  db: DatabaseSync,
  things: ThingsReads,
  actor: GateAuditActor = "data-plane"
): Promise<Reply | undefined> {
  if (request.method !== "GET") return undefined

  let action: ThingsReadAction | undefined
  let runOp: (() => Promise<Reply>) | undefined

  const listMatch = LIST_ROUTE.exec(request.path)
  if (listMatch) {
    action = "lists"
    const rawList = listMatch[1] ?? ""
    const listName = decodeURIComponent(rawList)
    runOp = async () => {
      const url = new URL(
        request.path + (request.query ? `?${request.query}` : ""),
        "http://localhost"
      )
      const daysParam = url.searchParams.get("daysAhead")
      const result =
        listName.toLowerCase() === "deadline"
          ? await things.listByDeadline(
              daysParam ? Math.max(0, parseInt(daysParam, 10) || 7) : 7
            )
          : await things.listTodos(listName)
      audit(db, actor, "lists", undefined, { items: result.items.length })
      return { status: 200, body: result }
    }
  } else if (ITEM_ROUTE.exec(request.path)) {
    action = "items"
    const itemMatch = ITEM_ROUTE.exec(request.path)!
    const rawId = itemMatch[1] ?? ""
    const id = decodeURIComponent(rawId)
    runOp = async () => {
      const item = await things.getItem(id)
      if (!item) {
        audit(db, actor, "items", "not_found", {})
        return apiError(404, "not_found", "no such item")
      }
      audit(db, actor, "items", undefined, { items: 1 })
      return { status: 200, body: item }
    }
  } else if (request.path === PROJECTS_PATH) {
    action = "projects"
    runOp = async () => {
      const url = new URL(
        request.path + (request.query ? `?${request.query}` : ""),
        "http://localhost"
      )
      const area = url.searchParams.get("area") ?? undefined
      const result = await things.listProjects(area)
      audit(db, actor, "projects", undefined, {
        projects: result.projects.length,
      })
      return { status: 200, body: result }
    }
  } else if (request.path === AREAS_PATH) {
    action = "areas"
    runOp = async () => {
      const result = await things.listAreas()
      audit(db, actor, "areas", undefined, { areas: result.areas.length })
      return { status: 200, body: result }
    }
  } else if (request.path === TAGS_PATH) {
    action = "tags"
    runOp = async () => {
      const result = await things.listTags()
      audit(db, actor, "tags", undefined, { tags: result.tags.length })
      return { status: 200, body: result }
    }
  }

  if (action === undefined || runOp === undefined) return undefined

  const attempt = beginConnectorRead(db, THINGS_CONNECTOR)
  if (!attempt.allowed) {
    const reason = attempt.reason ?? "connector_open"
    audit(db, actor, action, `refused.${reason}`, {})
    return apiError(
      503,
      "unavailable",
      reason === "connector_disabled"
        ? "connector is disabled"
        : "Things did not answer earlier, so Eido waits before it asks again. Try again in a few minutes"
    )
  }

  try {
    const reply = await runOp()
    if (reply.status === 200) {
      recordConnectorReadSuccess(db, THINGS_CONNECTOR, attempt)
    }
    return reply
  } catch (err) {
    const reply = handleFailure(db, actor, action, err)
    const code =
      typeof reply.body === "object" &&
      reply.body !== null &&
      "code" in reply.body
        ? reply.body.code
        : undefined
    if (code === "automation_denied") {
      disableConnectorAfterAuthFailure(db, THINGS_CONNECTOR)
    } else if (code === "session_unavailable") {
      markConnectorSessionUnavailable(db, THINGS_CONNECTOR)
    } else {
      const reason = err instanceof ThingsError ? err.reason : undefined
      // A read that never got its turn says nothing about Things.
      if (reason !== "busy")
        recordConnectorReadFailure(
          db,
          THINGS_CONNECTOR,
          reason ?? "unavailable",
          attempt
        )
    }
    return reply
  } finally {
    releaseConnectorProbe(db, THINGS_CONNECTOR, attempt)
  }
}
