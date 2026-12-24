import {
  validateCoreApiRoutineDraftRequest,
  validateCoreApiRoutineTryRequest,
} from "@eido/schemas"
import type { CoreApiRoutineDraft, CoreApiRoutineTry } from "@eido/schemas"
import { RoutineInvalid } from "../routines/index"
import type { RoutineRoutes } from "../routines/index"

// The routines of the owner on core (ADR 0025): when each runs and what its last runs came to, one
// try of a routine that is still being written, and a sentence turned into one. Nothing here saves a
// routine: the gate does that, with the owner's passkey.

export const ROUTINES_PATH = "/routines"
export const ROUTINE_TRY_PATH = "/routines/try"
export const ROUTINE_DRAFT_PATH = "/routines/draft"

type RoutineRouteResult<T> =
  | { ok: true; body: T }
  | { ok: false; code: "invalid"; issues: readonly string[] }
  | { ok: false; code: "busy" }

export async function routineTryRoute(
  routines: RoutineRoutes,
  body: unknown,
  signal: AbortSignal
): Promise<RoutineRouteResult<CoreApiRoutineTry>> {
  const request = validateCoreApiRoutineTryRequest(body)
  if (!request.ok) return { ok: false, code: "invalid", issues: request.errors }
  try {
    return {
      ok: true,
      body: await routines.try(request.value.routine, signal),
    }
  } catch (error) {
    if (error instanceof RoutineInvalid)
      return {
        ok: false,
        code: "invalid",
        issues: [`$.routine: ${error.message.slice(0, 200)}`],
      }
    throw error
  }
}

export async function routineDraftRoute(
  { draft }: RoutineRoutes,
  body: unknown,
  signal: AbortSignal
): Promise<RoutineRouteResult<CoreApiRoutineDraft>> {
  const request = validateCoreApiRoutineDraftRequest(body)
  if (!request.ok) return { ok: false, code: "invalid", issues: request.errors }
  if (draft === undefined) return { ok: false, code: "busy" }
  try {
    return { ok: true, body: await draft(request.value.text, signal) }
  } catch {
    return { ok: false, code: "busy" }
  }
}
