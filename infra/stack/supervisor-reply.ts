// What every route of the stack supervisor answers with: a refusal in the one shape the gate's
// client reads, and a body checked by its schema before anything looks at it.
import type { StackError, ValidationResult } from "@eido/schemas"

export type Reply = { status: number; body: unknown }

const MAX_TEXT = 2000

export const clip = (text: string): string =>
  text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT - 1)}…`

export const messageOf = (error: unknown): string =>
  clip(error instanceof Error ? error.message : String(error))

export const refuse = (
  status: number,
  error: StackError["error"],
  message: string
): Reply => ({
  status,
  body: { error, message: clip(message) } satisfies StackError,
})

/** The body, parsed and checked by its schema, or the 400 that refuses it. */
export function parseBody<T>(
  text: string,
  validate: (value: unknown) => ValidationResult<T>
): { ok: true; value: T } | { ok: false; reply: Reply } {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return {
      ok: false,
      reply: refuse(400, "invalid_body", "the body is not JSON"),
    }
  }
  const checked = validate(value)
  return checked.ok
    ? checked
    : {
        ok: false,
        reply: refuse(400, "invalid_body", checked.errors.join("; ")),
      }
}
