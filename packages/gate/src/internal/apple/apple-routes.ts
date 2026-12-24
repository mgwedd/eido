import type { DatabaseSync } from "node:sqlite"
import { validateGateAppleRequest } from "@eido/schemas"
import type { GateAppleRequest } from "@eido/schemas"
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
import type { AppleReads } from "./apple-adapter"
import { AppleError } from "./runner"

export const APPLE_CONNECTOR = "apple-eventkit"
const ROUTES: Readonly<
  Record<
    string,
    "list_calendars" | "list_reminder_lists" | "list_events" | "list_reminders"
  >
> = {
  "/apple/calendars": "list_calendars",
  "/apple/reminder-lists": "list_reminder_lists",
  "/apple/events": "list_events",
  "/apple/reminders": "list_reminders",
}
/** Event windows and the completed-reminder lookback share one bound. */
const READ_WINDOW_MS = 366 * 86_400_000

function readRequest(
  request: GateRequest,
  now: number
): GateAppleRequest | undefined {
  const operation = ROUTES[request.path]
  const args = Object.fromEntries(request.query)
  if (
    [...request.query.keys()].some(
      (key) => request.query.getAll(key).length !== 1
    )
  )
    return undefined
  const parsed = validateGateAppleRequest({ operation, args })
  if (!parsed.ok) return undefined
  if (parsed.value.operation === "list_events") {
    const { start, end } = parsed.value.args
    const duration = Date.parse(end) - Date.parse(start)
    if (!(duration > 0 && duration <= READ_WINDOW_MS)) return undefined
  }
  if (
    parsed.value.operation === "list_reminders" &&
    Date.parse(parsed.value.args.completedSince) < now - READ_WINDOW_MS
  )
    return undefined
  return parsed.value
}

/** What whoever asked is told, the assistant included: why, and what to do next. */
const WORDS = {
  disabled:
    "Calendar and Reminders are turned off in Eido, so nothing was read. The owner can turn them on under Connectors",
  waiting:
    "Calendar and Reminders did not answer earlier, so Eido waits before it asks again and nothing was read. Try again in a few minutes",
  denied:
    "The Mac does not let Eido read Calendar and Reminders. The owner can allow Eido Helper on the Mac, in System Settings > Privacy & Security, then reconnect it under Connectors in Eido",
  session:
    "Calendar and Reminders can be read only while the owner is logged in to the Mac, and Eido cannot reach their login session now. Nothing was read. Try again once they have logged in",
  unavailable:
    "Calendar and Reminders did not answer on the Mac, so nothing was read. Try again in a few minutes",
} as const

export async function appleRoute(
  request: GateRequest,
  db: DatabaseSync,
  apple: AppleReads,
  now: () => number = Date.now
): Promise<Reply | undefined> {
  const operation = ROUTES[request.path]
  if (request.method !== "GET" || operation === undefined) return undefined
  const parsed = readRequest(request, now())
  if (parsed === undefined)
    return apiError(400, "invalid_request", "Invalid Apple read parameters")
  const audit = (
    suffix: "" | `.${"refused" | "failed"}.${string}`,
    count = 0,
    skipped = 0
  ) =>
    append(db, {
      actor: "data-plane",
      action: `apple.read.${operation}${suffix}`,
      target: APPLE_CONNECTOR,
      detailHash: payloadHash({ items: count, skipped }),
    })
  const attempt = beginConnectorRead(db, APPLE_CONNECTOR)
  if (!attempt.allowed) {
    audit(`.refused.${attempt.reason ?? "connector_open"}`)
    return apiError(
      503,
      "unavailable",
      attempt.reason === "connector_disabled" ? WORDS.disabled : WORDS.waiting
    )
  }
  try {
    let body: { skipped: number }
    let count: number
    switch (parsed.operation) {
      case "list_calendars": {
        const result = await apple.listCalendars()
        body = result
        count = result.calendars.length
        break
      }
      case "list_reminder_lists": {
        const result = await apple.listReminderLists()
        body = result
        count = result.calendars.length
        break
      }
      case "list_events": {
        const result = await apple.listEvents(
          parsed.args.calendarId,
          parsed.args.start,
          parsed.args.end
        )
        body = result
        count = result.events.length
        break
      }
      case "list_reminders": {
        const result = await apple.listReminders(
          parsed.args.listId,
          parsed.args.completedSince
        )
        body = result
        count = result.reminders.length
        break
      }
      default:
        return apiError(
          400,
          "invalid_request",
          "Only Apple reads are available here"
        )
    }
    recordConnectorReadSuccess(db, APPLE_CONNECTOR, attempt)
    audit("", count, body.skipped)
    return { status: 200, body }
  } catch (error) {
    const code = error instanceof AppleError ? error.code : "unavailable"
    audit(`.failed.${code}`)
    // A caller's bad id or arguments says nothing about the Helper's health,
    // like an upstream 4xx on the mail and Things routes.
    if (code === "permission_denied")
      disableConnectorAfterAuthFailure(db, APPLE_CONNECTOR)
    else if (code === "session_unavailable")
      markConnectorSessionUnavailable(db, APPLE_CONNECTOR)
    else if (code !== "not_found" && code !== "invalid_request")
      recordConnectorReadFailure(db, APPLE_CONNECTOR, "unavailable", attempt)
    if (code === "not_found")
      return apiError(404, "not_found", "Apple calendar or list was not found")
    if (code === "invalid_request")
      return apiError(400, "invalid_request", "Invalid Apple read parameters")
    if (code === "permission_denied")
      return apiError(502, "auth_failed", WORDS.denied)
    if (code === "session_unavailable")
      return apiError(502, "session_unavailable", WORDS.session)
    return apiError(502, "unavailable", WORDS.unavailable)
  } finally {
    releaseConnectorProbe(db, APPLE_CONNECTOR, attempt)
  }
}
