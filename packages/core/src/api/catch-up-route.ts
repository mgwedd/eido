import type { DatabaseSync } from "node:sqlite"
import {
  validateCoreApiCatchUp,
  validateCoreApiCatchUpClearRequest,
  validateCoreApiCatchUpMessages,
  validateCoreApiCatchUpUpdate,
} from "@eido/schemas"
import type { CoreApiCatchUp, ValidationResult } from "@eido/schemas"
import type { CatchUpArea, Outcome } from "../catch-up/types"
import { invalid } from "../catch-up/types"
import { owedThreads } from "../prepared/thread"

// The catch-up's routes: the whole inbox in groups, the owner's changes to them, and the clearing,
// which is a proposal that waits for the owner. Reading a mailbox again runs in the background.

export const CATCH_UP_PATH = "/catch-up"
export const CATCH_UP_READ_PATH = "/catch-up/read"
export const CATCH_UP_CLEAR_PATH = "/catch-up/clear"
const CATCH_UP_GROUP_PATH = /^\/catch-up\/groups\/([a-z0-9][a-z0-9-]{0,59})$/

export interface CatchUpDeps {
  db: DatabaseSync
  area: CatchUpArea
}

type Refused<T> = { ok: false; allow?: never; issues?: never } & T

type Answer =
  | { ok: true; status: number; body: unknown }
  /** The methods the path takes. */
  | { ok: false; allow: readonly string[]; issues?: never }
  /** What the schema found wrong with the body. */
  | { ok: false; issues: readonly string[]; allow?: never }
  | Refused<Extract<Outcome<never>, { ok: false }>>

/** What is sent must match its schema; the message names paths only, never a value. */
function checked<T>(result: ValidationResult<T>, what: string): T {
  if (result.ok) return result.value
  throw new Error(`${what} validation failed`)
}

async function view(
  { db, area }: CatchUpDeps,
  now: Date
): Promise<CoreApiCatchUp> {
  return checked(
    validateCoreApiCatchUp({
      ...(await area.view()),
      // The same threads GET /mail lists under needsReply, mail and texts.
      replies: owedThreads(db, now).length,
    }),
    "catch-up"
  )
}

const MAX_OFFSET = 1_000_000

function groupPage(
  { area }: CatchUpDeps,
  id: string,
  params: URLSearchParams
): Answer {
  const offset = params.get("offset") ?? "0"
  if (!/^\d{1,7}$/.test(offset) || Number(offset) > MAX_OFFSET)
    return invalid("offset", "must be a whole number from 0")
  const page = area.members(id, {
    sender: params.get("sender"),
    offset: Number(offset),
  })
  return page === undefined
    ? { ok: false, code: "not_found", message: "no such group" }
    : {
        ok: true,
        status: 200,
        body: checked(validateCoreApiCatchUpMessages(page), "catch-up group"),
      }
}

/** Answers a catch-up request, or undefined when the path is not one of its routes. */
export async function catchUpRoute(
  deps: CatchUpDeps,
  request: {
    method: string
    path: string
    params: URLSearchParams
    json: () => Promise<unknown>
  },
  now: Date
): Promise<Answer | undefined> {
  const { method, path, params, json } = request
  const { area } = deps
  if (path === CATCH_UP_PATH) {
    if (method === "GET")
      return { ok: true, status: 200, body: await view(deps, now) }
    if (method !== "PUT") return { ok: false, allow: ["GET", "PUT"] }
    const change = validateCoreApiCatchUpUpdate(await json())
    if (!change.ok) return { ok: false, issues: change.errors }
    const updated = await area.update(change.value)
    // The groups after the change, so the page need not ask for them.
    return updated.ok
      ? { ok: true, status: 200, body: await view(deps, now) }
      : updated
  }
  if (path === CATCH_UP_READ_PATH) {
    if (method !== "POST") return { ok: false, allow: ["POST"] }
    area.read()
    return { ok: true, status: 202, body: await view(deps, now) }
  }
  if (path === CATCH_UP_CLEAR_PATH) {
    if (method !== "POST") return { ok: false, allow: ["POST"] }
    const wanted = validateCoreApiCatchUpClearRequest(await json())
    if (!wanted.ok) return { ok: false, issues: wanted.errors }
    const cleared = await area.clear(wanted.value)
    return cleared.ok ? { ...cleared, status: 201 } : cleared
  }
  const id = CATCH_UP_GROUP_PATH.exec(path)?.[1]
  if (id === undefined) return undefined
  return method === "GET"
    ? groupPage(deps, id, params)
    : { ok: false, allow: ["GET"] }
}
