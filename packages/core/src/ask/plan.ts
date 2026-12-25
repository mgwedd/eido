import { addDays, momentAt } from "../brief/local-time"
import type { DateBound, Period } from "../index/search"
import type { SearchPlan } from "./types"

const DATE =
  "^\\d{4}-\\d{2}-\\d{2}(T\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?)?(Z|[+-]\\d{2}:\\d{2})?)?$"
const DATE_RE = new RegExp(DATE)
const WANTS = ["count", "find", "summarize"] as const

/** JSON-schema mode turns this into a grammar, so the model can only answer with a plan. */
export const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["terms", "wants"],
  properties: {
    terms: {
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: { type: "string", minLength: 1, maxLength: 64 },
    },
    after: { type: "string", pattern: DATE },
    before: { type: "string", pattern: DATE },
    wants: { type: "string", enum: [...WANTS] },
  },
} as const satisfies Record<string, unknown>

/** Stable across requests, so the server's prompt cache keeps it. */
export const PLAN_SYSTEM = [
  "You turn the owner's question about their messages into a search plan.",
  "Reply with JSON only: terms (search words), optional after and before (ISO dates; after is inclusive, before is exclusive), and wants.",
  'wants is "count" when the question asks how many, "find" when it asks for specific messages or facts, "summarize" when it asks for an overview.',
  "Use the words most likely to appear in the messages. Leave out filler words and dates.",
].join("\n")

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

const isWant = (value: unknown): value is SearchPlan["wants"] =>
  WANTS.some((w) => w === value)

function optionalDate(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  return typeof value === "string" && DATE_RE.test(value) ? value : null
}

/** The model's plan text, checked field by field. Null when it is not a usable plan. */
export function parsePlan(text: string): SearchPlan | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  return planFrom(value)
}

/** A parsed JSON value's plan fields, checked field by field. Other keys are ignored. */
export function planFrom(value: unknown): SearchPlan | null {
  if (!isRecord(value)) return null
  const { terms, wants } = value
  if (!Array.isArray(terms) || !isWant(wants)) return null
  const cleaned = terms
    .filter((t): t is string => typeof t === "string")
    .map((t) => t.trim())
    .filter((t) => t !== "")
  if (cleaned.length === 0 || cleaned.length !== terms.length) return null
  const after = optionalDate(value["after"])
  const before = optionalDate(value["before"])
  if (after === null || before === null) return null
  return {
    terms: cleaned,
    wants,
    ...(after === undefined ? {} : { after }),
    ...(before === undefined ? {} : { before }),
  }
}

/**
 * The period a plan's dates name. The model was told the owner's own date, so a date is the owner's
 * day in `timezone`, from its first moment, and a time it adds is one on the owner's clock, whatever
 * offset is written after it.
 */
export function planPeriod(plan: SearchPlan, timezone: string): Period {
  const { after, before } = plan
  const parts = (value: string) => {
    const [date = "", clock = ""] = value.split("T")
    const [hours = 0, minutes = 0, seconds = 0] = (
      /^[\d:]+/.exec(clock)?.[0] ?? ""
    )
      .split(":")
      .map(Number)
    const at = momentAt(date, hours * 60 + minutes, timezone)
    at.setUTCSeconds(seconds)
    return {
      date,
      midnight: hours + minutes + seconds === 0,
      at: at.toISOString().slice(0, 19),
    }
  }
  const bound = (value: string, end: boolean): DateBound => {
    const { date, midnight, at } = parts(value)
    // A document with a day and no time began with that day, so an end within the day takes it in.
    return { at, day: end && !midnight ? addDays(date, 1) : date }
  }
  return {
    ...(after === undefined ? {} : { after: bound(after, false) }),
    ...(before === undefined ? {} : { before: bound(before, true) }),
  }
}

/**
 * Focused or broad, by a fixed rule on the parsed plan: an overview ("summarize") is broad and may
 * read whole documents with their threads; a count or a lookup is focused and reads ranked
 * passages.
 */
export function askScope(plan: SearchPlan): "focused" | "broad" {
  return plan.wants === "summarize" ? "broad" : "focused"
}
