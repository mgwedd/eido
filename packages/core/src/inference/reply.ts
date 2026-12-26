import type { InferenceRequest, InferenceResult } from "./types"

// Whether a model's reply can be used, and why one could not, for the pair of models on the Mac
// (small.ts): a reply the small one got wrong goes to the main one.

export type ReplyLog = (
  event: string,
  fields?: Readonly<Record<string, string>>
) => void

/** A model answered, but not with a usable reply. `code` is the fixed reason word the log gets. */
export class ReplyRejectedError extends Error {
  readonly code:
    "empty_reply" | "invalid_json" | "schema_mismatch" | "truncated"

  constructor(code: ReplyRejectedError["code"]) {
    super(`the provider's reply was rejected: ${code}`)
    this.name = "ReplyRejectedError"
    this.code = code
  }
}

/**
 * Throws `ReplyRejectedError` when the reply is empty or, for a request in JSON-schema mode, is
 * not JSON or does not match the schema. A request with no schema takes free text, so only
 * emptiness is checked.
 */
export function checkReply(
  reply: InferenceResult,
  req: InferenceRequest
): void {
  if (reply.text.trim() === "") throw new ReplyRejectedError("empty_reply")
  if (req.jsonSchema === undefined) return
  let value: unknown
  try {
    value = JSON.parse(reply.text)
  } catch {
    throw new ReplyRejectedError("invalid_json")
  }
  if (!matchesSchema(req.jsonSchema, value))
    throw new ReplyRejectedError("schema_mismatch")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasType(type: unknown, value: unknown): boolean {
  switch (type) {
    case "object":
      return isRecord(value)
    case "array":
      return Array.isArray(value)
    case "string":
      return typeof value === "string"
    case "number":
      return typeof value === "number" && Number.isFinite(value)
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
    case "boolean":
      return typeof value === "boolean"
    case "null":
      return value === null
    default:
      return true
  }
}

function patternMatches(pattern: unknown, value: string): boolean {
  if (typeof pattern !== "string") return true
  try {
    return new RegExp(pattern, "u").test(value)
  } catch {
    // The caller's own pattern is not the model's fault.
    return true
  }
}

/**
 * Whether `value` satisfies `schema` for the keywords request schemas use: `type`, `enum`,
 * `const`, `properties`, `required`, `additionalProperties: false`, `items`, `minItems`,
 * `maxItems`, `minLength`, `maxLength`, `pattern`, `minimum` and `maximum`. Any other keyword is
 * not enforced here; the caller still parses the reply with its own schema. Core has no JSON
 * Schema dependency, and `@eido/schemas` does not export its validator.
 */
function matchesSchema(schema: unknown, value: unknown): boolean {
  if (!isRecord(schema)) return true
  if (!hasType(schema["type"], value)) return false
  const allowed = schema["enum"]
  if (
    Array.isArray(allowed) &&
    !allowed.some((entry) => JSON.stringify(entry) === JSON.stringify(value))
  )
    return false
  if (
    "const" in schema &&
    JSON.stringify(schema["const"]) !== JSON.stringify(value)
  )
    return false
  if (typeof value === "string") {
    const length = [...value].length
    const min = schema["minLength"]
    const max = schema["maxLength"]
    if (typeof min === "number" && length < min) return false
    if (typeof max === "number" && length > max) return false
    if (!patternMatches(schema["pattern"], value)) return false
  }
  if (typeof value === "number") {
    const min = schema["minimum"]
    const max = schema["maximum"]
    if (typeof min === "number" && value < min) return false
    if (typeof max === "number" && value > max) return false
  }
  if (Array.isArray(value)) {
    const min = schema["minItems"]
    const max = schema["maxItems"]
    if (typeof min === "number" && value.length < min) return false
    if (typeof max === "number" && value.length > max) return false
    if (!value.every((item) => matchesSchema(schema["items"], item)))
      return false
  }
  if (isRecord(value)) {
    const properties = isRecord(schema["properties"])
      ? schema["properties"]
      : {}
    const required = schema["required"]
    if (
      Array.isArray(required) &&
      required.some((key) => typeof key === "string" && !(key in value))
    )
      return false
    if (
      schema["additionalProperties"] === false &&
      Object.keys(value).some((key) => !(key in properties))
    )
      return false
    for (const [key, sub] of Object.entries(properties)) {
      if (key in value && !matchesSchema(sub, value[key])) return false
    }
  }
  return true
}

/** A short label for why a provider failed: an error code, or the error's name. Never its message. */
export function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return "unknown"
  return "code" in error && typeof error.code === "string"
    ? error.code
    : error.name
}
