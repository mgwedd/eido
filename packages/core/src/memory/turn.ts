import { queueWith } from "../ask/queue"
import type { AskMemory, AskResult } from "../ask/types"
import type { Turn } from "../conversation/types"
import type { InferenceQueue } from "../inference/queue"
import { createRemember } from "./capture"
import { repeatedIn } from "./repeats"
import { memoryText } from "./text"
import type { KnownMemories, Memory, MemoryStore, Remember } from "./types"

type SaidTurn = Pick<Turn, "id" | "text">

type ReadStore = Pick<MemoryStore, "list" | "usedBy">

/** What each turn repeats, kept while the memories stay as they are: a chat only gets longer. */
const read = new WeakMap<
  ReadStore,
  { of: string; turns: Map<string, readonly string[]> }
>()

/** The memories these turns said, were written with, or hold the words of. */
function memoriesOf(store: ReadStore, turns: readonly SaidTurn[]): Memory[] {
  const memories = store.list()
  const of = JSON.stringify(memories.map(({ id, text }) => [id, text]))
  let known = read.get(store)
  if (known?.of !== of) {
    known = { of, turns: new Map() }
    read.set(store, known)
  }
  const found = new Set(store.usedBy(turns.map(({ id }) => id)))
  const repeated = repeatedIn(memories)
  for (const { id: turn, text } of turns) {
    const ids = known.turns.get(turn) ?? repeated(text).map(({ id }) => id)
    known.turns.set(turn, ids)
    for (const id of ids) found.add(id)
  }
  return memories.filter(({ id }) => found.has(id))
}

const onMac = (queue: InferenceQueue): InferenceQueue =>
  queueWith(queue, { onMac: true })

export interface TurnMemoriesDeps {
  store: MemoryStore
  /** The model queue of the turn. */
  queue: InferenceQueue
  /** The owner's question, with the id it is stored under. */
  question: SaidTurn
  /** The earlier turns the answer is written with. */
  earlier: readonly SaidTurn[]
  /** Whether the question was typed. Nothing is saved from any other. */
  typed: boolean
  signal?: AbortSignal
}

export interface TurnMemories {
  memory: AskMemory
  /**
   * `queue` for every request of the turn: only on this Mac when the question or an earlier turn
   * says a memory. What the question itself saves is `ask`'s to mark.
   */
  queue: InferenceQueue
  /**
   * Whether the question itself says a memory, so no AI outside eido may be asked it. An earlier
   * turn that says one does not count: none of them is told what was said before.
   */
  saysMemory: boolean
  /**
   * Links the question to the memories it says, and the answer to every memory it may hold words
   * of, just before it is stored under this id: those in its prompts, those the question or an
   * earlier turn says, and those it says it kept.
   */
  link: (answer: string, result: Pick<AskResult, "remembered">) => Promise<void>
}

/** The memories of one owner's chat turn (ADR 0027). */
export function turnMemories(deps: TurnMemoriesDeps): TurnMemories {
  const { store, queue, question, earlier, typed, signal } = deps
  // With their words as they are now: one that changes while the answer is written must not leave
  // an answer that rests on the old ones.
  let used: KnownMemories["memories"][number][] = memoriesOf(store, earlier)
  let asked = memoriesOf(store, [question])
  const saysMemory = asked.length > 0
  const saysOne = used.length > 0 || saysMemory
  const save = createRemember({
    store,
    turn: question.id,
    memoryText,
    ...(signal === undefined ? {} : { signal }),
  })
  const remember: Remember = async (message, given) => {
    const captured = await save(message, given)
    // Those that were there already too: the answer is to a question that says them. One that the
    // question itself changed counts as it is now.
    const changed = new Set(captured?.remembered.map(({ id }) => id))
    // The earlier turns that said the old words are left out by now, so the answer rests on none.
    used = used.filter(({ id }) => !changed.has(id))
    asked = [
      ...asked.filter(({ id }) => !changed.has(id)),
      ...memoriesOf(store, [question]),
    ]
    return captured
  }
  return {
    memory: {
      known: () => ({ memories: store.list() }),
      onUsed: (memories) => used.push(...memories),
      ...(typed ? { remember } : {}),
    },
    queue: saysOne ? onMac(queue) : queue,
    saysMemory,
    link: async (answer, { remembered = [] }) => {
      // It can have been stored just after a memory it says was deleted.
      await store.used(question.id, asked)
      await store.used(answer, [...used, ...asked, ...remembered])
    },
  }
}

/**
 * `queue` for a summary of these turns: only on this Mac when one of them says a memory or was
 * written with one.
 */
export const queueForTurns = (
  queue: InferenceQueue,
  store: ReadStore,
  turns: readonly SaidTurn[]
): InferenceQueue =>
  memoriesOf(store, turns).length === 0 ? queue : onMac(queue)
