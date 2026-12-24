import type { AskMemory, AskResult } from "../ask/types"
import { createRemember } from "./capture"
import { memoryText } from "./text"
import type { KnownMemories, MemoryStore } from "./types"

export interface TurnMemoriesDeps {
  store: MemoryStore
  /** The id of the owner's stored question. */
  question: string
  /** The ids of the earlier turns the answer is written with. */
  earlier: readonly string[]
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
  const { store, question, earlier, signal } = deps
  const used: KnownMemories["memories"][number][] = []
  // With their words as they are now: one that changes while the answer is written must not leave
  // an answer that rests on the old ones.
  const before = new Set(store.usedBy(earlier))
  used.push(...store.list().filter(({ id }) => before.has(id)))
  return {
    memory: {
      known: () => ({ memories: store.list() }),
      onUsed: (memories) => used.push(...memories),
      remember: createRemember({
        store,
        turn: question,
        memoryText,
        ...(signal === undefined ? {} : { signal }),
      }),
    },
    link: (answer, { remembered = [] }) =>
      store.used(answer, [...used, ...remembered]),
  }
}
