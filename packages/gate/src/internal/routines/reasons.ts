/**
 * Why the gate let go of a change that a routine had waiting (ADR 0026): the reason on its history
 * row, and the sentence Activity shows.
 */
export const ROUTINE_REASONS = {
  lapsed:
    "Nobody answered before its routine asked again, so eido let this one go",
  routine_changed: "You changed or deleted its routine, so eido let it go",
} as const

export type RoutineReason = keyof typeof ROUTINE_REASONS

export function isRoutineReason(reason: unknown): reason is RoutineReason {
  return typeof reason === "string" && Object.hasOwn(ROUTINE_REASONS, reason)
}
