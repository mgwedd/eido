import type { FEATURES } from "./features/index"
import type { Fact } from "./model"

export * from "./model"
export * from "./compose"
export * from "./engine"
export { FEATURES } from "./features/index"

type Checks = (typeof FEATURES)[number]["checks"][number]
export type CheckId = Checks["id"]
/** The answers check `Id` has words for. */
export type CheckCode<Id extends CheckId> = keyof Extract<
  Checks,
  { id: Id }
>["codes"] &
  string

/** A fact, checked by the compiler against the feature's own words. */
export const fact = <const Id extends CheckId>(
  check: Id,
  code: CheckCode<Id>,
  detail?: string
): Fact => ({ check, code, ...(detail === undefined ? {} : { detail }) })
