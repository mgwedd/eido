import type {
  CoreApiRoutineDraft,
  CoreApiRoutineTry,
  CoreApiRoutines,
  GateProposeResult,
  GateRoutine,
  GateRoutineAlertRequest,
  GateRoutineCheck,
  GateRoutineCheckRequest,
  GateRoutineInForce,
  GateRoutineProposeRequest,
} from "@eido/schemas"
import type { AppleCalendarSelection } from "../connectors/apple-calendar/config"
import type { InferenceQueue } from "../inference/queue"
import type { ProposeDeps } from "../propose/propose"

/**
 * What core asks of the gate for the owner's routines (ADR 0025). The gate holds them, signed; core
 * only runs them. A refusal is a `GateRequestError` whose code is a `RoutineWhy` where one fits.
 */
export interface RoutineGate {
  list: () => Promise<GateRoutineInForce[]>
  /** What would become of a step. Nothing is stored and nothing runs. */
  check: (request: GateRoutineCheckRequest) => Promise<GateRoutineCheck>
  propose: (
    routineId: string,
    request: GateRoutineProposeRequest
  ) => Promise<GateProposeResult>
  alert: (routineId: string, request: GateRoutineAlertRequest) => Promise<void>
}

/** The model on the Mac. `queue` hands every job the local client, whatever routes are signed. */
export interface RoutineModel {
  queue: InferenceQueue
  /** What one request may read, in estimated tokens. */
  budgetTokens: number
}

/** What a change that the model writes may name, as for the request box. */
export type WriteTargets = Pick<ProposeDeps, "emailConnectors" | "things"> & {
  apple?: ProposeDeps["apple"] & { selection: AppleCalendarSelection }
}

/** What the app asks core about the routines. None of it saves or changes one. */
export interface RoutineRoutes {
  state: () => Promise<CoreApiRoutines>
  try: (routine: GateRoutine, signal: AbortSignal) => Promise<CoreApiRoutineTry>
  /** Absent when no model is configured. */
  draft?: (text: string, signal: AbortSignal) => Promise<CoreApiRoutineDraft>
}
