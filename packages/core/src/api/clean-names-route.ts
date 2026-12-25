import { validateCoreApiCleanNamesRequest } from "@eido/schemas"
import type { CoreApiCleanNames } from "@eido/schemas"

export const CLEAN_NAMES_PATH = "/clean/names"
/** Forty thousand characters as JSON, in any script. */
export const CLEAN_NAMES_BODY_BYTES = 256 * 1024

/** `cleanNames` bound to core's index and its local model queue. */
export type CleanNamer = (text: string) => Promise<CoreApiCleanNames>

export type CleanNamesRouteResult =
  | { ok: true; body: CoreApiCleanNames }
  | { ok: false; issues: readonly string[] }

/** Validates the body and looks for names. The text and the names are never logged. */
export async function cleanNamesRoute(
  find: CleanNamer,
  raw: unknown
): Promise<CleanNamesRouteResult> {
  const checked = validateCoreApiCleanNamesRequest(raw)
  if (!checked.ok) return { ok: false, issues: checked.errors }
  return { ok: true, body: await find(checked.value.text) }
}
