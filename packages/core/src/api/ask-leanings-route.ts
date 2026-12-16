import type { AskRoute, CoreApiAskLeanings } from "@eido/schemas"
import { validateCoreApiAskLeanings } from "@eido/schemas"
import { computeLeanings, orderedCapabilities } from "../ask/capabilities"
import type { ConversationStore } from "../conversation/store"

export const ASK_LEANINGS_PATH = "/ask/leanings"
export const ASK_LEANINGS_RESET_PATH = "/ask/leanings/reset"

type LeaningsStore = Pick<
  ConversationStore,
  "userTurnsSince" | "assistantTurnsSince" | "leaningsResetAt" | "resetLeanings"
>

export type AskLeaningsResult =
  | { ok: true; body: CoreApiAskLeanings }
  | { ok: false; code: "internal"; message: string }

/**
 * What Ask has counted since the owner last reset it (#1298): their questions, the route taken
 * for each answer, and the tool areas they named. Counts only, taken from the stored turns.
 */
export function askLeaningsRoute(store: LeaningsStore): AskLeaningsResult {
  const resetAt = store.leaningsResetAt()
  const questions = store.userTurnsSince(resetAt)
  const routes: Record<AskRoute, number> = {
    search: 0,
    read: 0,
    propose: 0,
    chat: 0,
  }
  for (const turn of store.assistantTurnsSince(resetAt)) {
    if (turn.route !== undefined) routes[turn.route] += 1
  }
  const areas = computeLeanings(store, resetAt)
  const body = {
    since: resetAt ?? questions[0]?.at ?? null,
    questions: questions.length,
    routes,
    areas,
    order: orderedCapabilities(areas).map((c) => c.area),
  }
  const validation = validateCoreApiAskLeanings(body)
  if (!validation.ok) {
    return { ok: false, code: "internal", message: "invalid leanings response" }
  }
  return { ok: true, body: validation.value }
}

/** Count leanings again from `now`. Stored turns stay; the next read ignores the older ones. */
export async function askLeaningsResetRoute(
  store: LeaningsStore,
  now: Date
): Promise<AskLeaningsResult> {
  await store.resetLeanings(now.toISOString())
  return askLeaningsRoute(store)
}
