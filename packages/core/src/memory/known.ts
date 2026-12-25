import type { KnownMemories } from "./types"

/** Whether every memory that something was written with is still there, in the same words. */
export function stillKnown(
  used: KnownMemories["memories"],
  known: KnownMemories
): boolean {
  const now = new Map(known.memories.map(({ id, text }) => [id, text]))
  return used.every(({ id, text }) => now.get(id) === text)
}
