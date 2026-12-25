import { validateCoreApiAskStopRequest } from "@eido/schemas"

// Stopping a question. A phone that locks closes the answer's event stream just as a pressed Stop
// does, and that question must go on: its answer waits in the thread. So a closed stream stops
// nothing, and Stop says so itself, with the `askId` the question carried.

export const ASK_STOP_PATH = "/ask/stop"

/** How many ids stopped before their question arrived are remembered. */
const EARLY_STOPS = 100

export interface AskStops {
  /**
   * The signal for one question, and `end` for when it is over. A question with no id cannot be
   * named, so nothing stops it.
   */
  begin(askId: string | undefined): { signal: AbortSignal; end: () => void }
  /** Stops the question `askId` names; one that has not arrived yet is stopped when it does. */
  stop(askId: string): void
}

export function createAskStops(): AskStops {
  const running = new Map<string, AbortController>()
  const early = new Set<string>()
  return {
    begin(askId) {
      const controller = new AbortController()
      if (askId === undefined)
        return { signal: controller.signal, end: () => undefined }
      if (early.delete(askId)) controller.abort()
      running.set(askId, controller)
      return {
        signal: controller.signal,
        end: () => {
          if (running.get(askId) === controller) running.delete(askId)
        },
      }
    },
    stop(askId) {
      const controller = running.get(askId)
      if (controller !== undefined) {
        controller.abort()
        return
      }
      early.add(askId)
      const [oldest] = early
      if (early.size > EARLY_STOPS && oldest !== undefined) early.delete(oldest)
    },
  }
}

export type AskStopResult =
  { ok: true } | { ok: false; code: "invalid"; issues: readonly string[] }

/**
 * `POST /ask/stop`. The answer is the same whether or not the question still ran. A question whose
 * change the gate had accepted goes on to its end: nothing more is proposed, and its answer, with
 * what was proposed, is stored in the thread and sent as the stream's `final`.
 */
export function askStopRoute(stops: AskStops, raw: unknown): AskStopResult {
  const checked = validateCoreApiAskStopRequest(raw)
  if (!checked.ok) return { ok: false, code: "invalid", issues: checked.errors }
  stops.stop(checked.value.askId)
  return { ok: true }
}
