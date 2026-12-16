import { validateCoreApiAskLeanings } from "@eido/schemas"
import type { CoreApiAskLeanings } from "@eido/schemas"
import { tracedFetch } from "@/lib/traced-fetch"

export type Leanings = CoreApiAskLeanings
export type LeaningsArea = Leanings["order"][number]

export type LeaningsLoad =
  { status: "ready"; value: Leanings } | { status: "error" }

async function parse(response: Response): Promise<LeaningsLoad> {
  if (!response.ok) return { status: "error" }
  const checked = validateCoreApiAskLeanings(await response.json())
  return checked.ok
    ? { status: "ready", value: checked.value }
    : { status: "error" }
}

/** The counts core keeps from the questions asked since the last reset. */
export async function loadLeanings(signal: AbortSignal): Promise<LeaningsLoad> {
  try {
    return await parse(
      await tracedFetch("/api/core/ask/leanings", {
        cache: "no-store",
        signal,
      })
    )
  } catch {
    return { status: "error" }
  }
}

/** Starts the counts again from now. Core keeps every conversation and answers with the fresh counts. */
export async function resetLeanings(
  signal: AbortSignal
): Promise<LeaningsLoad> {
  try {
    return await parse(
      await tracedFetch("/api/core/ask/leanings/reset", {
        method: "POST",
        cache: "no-store",
        signal,
      })
    )
  } catch {
    return { status: "error" }
  }
}

const AREA_LABELS: Readonly<Record<LeaningsArea, string>> = {
  email: "Email",
  calendar: "Calendar",
  files: "Files",
  things: "Things",
}

export function areaLabel(area: LeaningsArea): string {
  return AREA_LABELS[area]
}

/** The order core starts from before anything is counted. */
export const DEFAULT_ORDER: readonly LeaningsArea[] = [
  "email",
  "calendar",
  "files",
  "things",
]

export function questionsLabel(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "question" : "questions"}`
}

/** "Since Sep 14". The year is added only when the counting began in an earlier year. */
export function sinceLabel(
  since: string | null,
  now: Date = new Date()
): string | undefined {
  if (since === null) return undefined
  const date = new Date(since)
  if (Number.isNaN(date.getTime())) return undefined
  const sameYear = date.getUTCFullYear() === now.getUTCFullYear()
  return `Since ${new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: "UTC",
  }).format(date)}`
}
