import { GateUnconfirmedError } from "@eido/gate"
import type { AskResult } from "../ask/types"

// A question asked again under the `askId` of the first. A phone that lost its answer sends the
// question again, and one that asked for a change must not make that change twice: it gets the first
// one's answer, waiting for it while it is still being written. Only a question that failed before
// anything was proposed is asked afresh.

/** How many questions are remembered, oldest forgotten first. */
const REMEMBERED = 100

/** Who asked what, and where: an id stands for one question. */
export interface Asked {
  role: "owner" | "assistant"
  conversationId: string
  question: string
}

export interface AskOnce {
  /** The first one's answer, or its failure; `"other"` when the id names another question. Undefined: ask. */
  earlier(askId: string, asked: Asked): Promise<AskResult> | "other" | undefined
  /** Remembers the answer to a question that is being asked now. */
  remember(askId: string, asked: Asked, answer: Promise<AskResult>): void
}

/** `stored`: whether a question with this id is kept from before core started or forgot it. */
export function createAskOnce(stored: (askId: string) => boolean): AskOnce {
  const known = new Map<
    string,
    { asked: Asked; answer: Promise<AskResult> | undefined }
  >()
  return {
    earlier(askId, asked) {
      const first = known.get(askId)
      if (first === undefined)
        return stored(askId)
          ? Promise.reject(new GateUnconfirmedError("asked before"))
          : undefined
      return first.asked.role === asked.role &&
        first.asked.conversationId === asked.conversationId &&
        first.asked.question === asked.question
        ? first.answer
        : "other"
    },
    remember(askId, asked, answer) {
      const entry: ReturnType<typeof known.get> = { asked, answer }
      known.delete(askId)
      known.set(askId, entry)
      const [oldest] = known.keys()
      if (known.size > REMEMBERED && oldest !== undefined) known.delete(oldest)
      answer.catch((error: unknown) => {
        // Nothing was proposed, so the same question may run again.
        if (!(error instanceof GateUnconfirmedError)) entry.answer = undefined
      })
    },
  }
}
