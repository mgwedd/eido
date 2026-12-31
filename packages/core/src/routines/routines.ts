import type { DatabaseSync } from "node:sqlite"
import type { CoreApiRoutineDraft } from "@eido/schemas"
import type { EmailConnectorChoice } from "../propose/email-connectors"
import { draftRoutine } from "./draft"
import { routinesInForce } from "./list"
import { createAddressBook } from "./people"
import { scheduleRoutines } from "./schedule"
import type { RoutineScheduler, RoutineSchedulerDeps } from "./schedule"
import { routinesState } from "./state"
import { tryRoutine } from "./try"
import type { RoutineRoutes, WriteTargets } from "./types"

export interface RoutinesDeps extends Omit<RoutineSchedulerDeps, "targets"> {
  targets: WriteTargets & {
    emailConnectors: () => Promise<readonly EmailConnectorChoice[]>
  }
  ownerName: () => Promise<string>
}

export type Routines = RoutineScheduler & {
  routes: RoutineRoutes
  /** The routine a sentence of the owner comes to; absent when no model is configured. */
  draft?: (text: string, signal?: AbortSignal) => Promise<CoreApiRoutineDraft>
}

/** Runs the owner's routines and answers what the app asks about them. */
export function createRoutines(db: DatabaseSync, deps: RoutinesDeps): Routines {
  const { gate, memories, model, own, ownerName } = deps
  const { passwordsOf, targets, timezone } = deps
  const now = deps.now ?? ((): Date => new Date())
  const addressesOf = createAddressBook(db, own)
  const draft: Routines["draft"] =
    model === undefined
      ? undefined
      : async (text, signal = new AbortController().signal) =>
          draftRoutine(
            text,
            {
              model,
              addressesOf,
              accounts: targets.emailConnectors,
              ownerName: await ownerName(),
              timezone: await timezone(),
              now,
            },
            signal
          )
  return {
    ...scheduleRoutines(db, deps),
    ...(draft === undefined ? {} : { draft }),
    routes: {
      state: async () => {
        const [{ routines }, zone] = await Promise.all([
          routinesInForce(db, gate),
          timezone(),
        ])
        return routinesState(db, routines, zone, now())
      },
      try: async (routine, signal) =>
        tryRoutine(
          routine,
          {
            db,
            gate,
            targets,
            passwordsOf,
            own,
            now,
            timezone: await timezone(),
            ...(model === undefined ? {} : { model }),
            ...(memories === undefined ? {} : { memories }),
          },
          signal
        ),
      ...(draft === undefined ? {} : { draft }),
    },
  }
}
