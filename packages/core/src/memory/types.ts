import type { AskRemembered, CoreApiMemory } from "@eido/schemas"
import type { InferenceQueue } from "../inference/queue"

// What the owner told eido about how they like things (ADR 0026). A memory holds the owner's own
// words, said in the chat or typed in the list, and nothing else ever writes one: no mail, text,
// file, page, tool result or model reply. It shapes answers and drafts on this Mac. It is never a
// rule: nothing that decides access or approval reads one.

export type Memory = CoreApiMemory

/** Why words were not kept. `secret`: they hold a password, a code or a card or account number. */
export type MemoryRefusal = "full" | "secret" | "unusable"

export type MemorySaved =
  | {
      ok: true
      memory: Memory
      /** What it said before, when these words changed one. */
      before?: string
      /** The same words were there already: nothing was written. */
      known?: true
    }
  | { ok: false; reason: MemoryRefusal }

export interface MemoryStore {
  /** Newest first. */
  list: () => Memory[]
  /** `turn` is the owner's chat turn that said it. */
  save: (
    text: string,
    from: { origin: Memory["origin"]; turn?: string }
  ) => Promise<MemorySaved>
  /** Undefined when there is no such memory, or it no longer says `was`. */
  change: (
    id: string,
    text: string,
    from?: { turn?: string; was?: string }
  ) => Promise<MemorySaved | undefined>
  /** False when there was none, or it no longer says `was`. */
  remove: (id: string, was?: string) => Promise<boolean>
  /**
   * Notes which memories a turn was written with, so forgetting one reaches it too. Best called
   * just before the turn is stored, so it is never there without its links. A memory that is gone
   * by then has the turn left out at once, and so has one given with its words that says something
   * else by now. An id alone cannot tell that it was changed.
   */
  used: (
    turn: string,
    memories: readonly (string | Pick<Memory, "id" | "text">)[]
  ) => Promise<void>
  /** The memories any of these turns was written with, or came from. */
  usedBy: (turns: readonly string[]) => string[]
}

/** The memories one turn or draft is written with. */
export interface KnownMemories {
  memories: readonly Pick<Memory, "id" | "text">[]
}

/** What saving from one message came to. */
export interface Captured {
  remembered: AskRemembered[]
  /**
   * Words the owner asked eido to keep that it does not, and why. `untyped`: nobody saw the
   * question being typed.
   */
  refused?: MemoryRefusal | "untyped"
  /** The message asks for nothing else, so the turn ends with saying what was kept. */
  only: boolean
  /**
   * The message without what the owner only asked eido to remember, when that leaves a request: all
   * that a text for somebody else is written from (rule 7).
   */
  rest?: string
  /** `rest` leaves out a secret that is not kept, so nothing is to be written from the message. */
  withheld?: true
}

/** Saves what the owner says about how they like things. Runs only on the owner's own chat turn. */
export type Remember = (
  message: string,
  queue: InferenceQueue
) => Promise<Captured | undefined>
