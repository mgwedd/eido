import { queueWith } from "../ask/queue"
import type { AskMemory, AskResult } from "../ask/types"
import type { InferenceQueue } from "../inference/queue"
import { createRemember } from "./capture"
import { memoryText } from "./text"
import type { KnownMemories, MemoryStore, Remember } from "./types"

export interface TurnMemoriesDeps {
  store: MemoryStore
  /** The id of the owner's stored question. */
  question: string
  /** The ids of the earlier turns the answer is written with. */
  earlier: readonly string[]
  /** Whether the question was typed. Nothing is saved from any other. */
  typed: boolean
  signal?: AbortSignal
}

export interface TurnMemories {
  memory: AskMemory
  /**
   * Links the answer to every memory it may hold words of, just before it is stored under this id:
   * those in its prompts, those the earlier turns were written with, and those it says it kept.
   */
  link: (answer: string, result: Pick<AskResult, "remembered">) => Promise<void>
}

/** The memories of one owner's chat turn (ADR 0026). */
export function turnMemories(deps: TurnMemoriesDeps): TurnMemories {
  const { store, question, earlier, typed, signal } = deps
  const used: KnownMemories["memories"][number][] = []
  // With their words as they are now: one that changes while the answer is written must not leave
  // an answer that rests on the old ones.
  const saidIn = (turns: readonly string[]): void => {
    const ids = new Set(store.usedBy(turns))
    used.push(...store.list().filter(({ id }) => ids.has(id)))
  }
  saidIn(earlier)
  const save = createRemember({
    store,
    turn: question,
    memoryText,
    ...(signal === undefined ? {} : { signal }),
  })
  const remember: Remember = async (message, queue) => {
    const captured = await save(message, queue)
    // Those that were there already too: the answer is to a question that says them.
    saidIn([question])
    return captured
  }
  return {
    memory: {
      known: () => ({ memories: store.list() }),
      onUsed: (memories) => used.push(...memories),
      ...(typed ? { remember } : {}),
    },
    link: (answer, { remembered = [] }) =>
      store.used(answer, [...used, ...remembered]),
  }
}

/**
 * `queue` for prompts that hold these turns: only on this Mac when one of them said a memory or
 * was written with one. Decided once for a turn or a summary, so no step of it can miss it.
 */
export function queueForTurns(
  queue: InferenceQueue,
  store: Pick<MemoryStore, "usedBy">,
  turns: readonly { id: string }[]
): InferenceQueue {
  return store.usedBy(turns.map(({ id }) => id)).length === 0
    ? queue
    : queueWith(queue, { onMac: true })
}
