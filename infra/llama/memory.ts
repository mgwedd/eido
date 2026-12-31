// Whether the main model and the small one fit in this machine's memory at once. llama-server keeps
// the whole model in memory the GPU can read, and macOS limits that memory to a share of the total.
// Past the limit a Mac swaps until it stops answering, so a pair that does not fit is
// refused before anything starts.
import type { ModelProfile } from "./lock.ts"

/**
 * What a running server holds over its model file: the KV cache, the compute buffers and itself.
 * The most measured is 16.6 GB resident for a 14.4 GB file (infra/llama-server.md, #732), 1.15
 * times. `ps` counts in powers of two, so the true ratio may be 1.23; 1.25 covers both.
 */
export const RESIDENT_FACTOR = 1.25

/**
 * The share of memory macOS lets the GPU wire by default: three quarters on the 36 GB Mac this was
 * measured on. Macs with less are reported to give two thirds, so they are held to that.
 */
export const gpuShare = (totalMemory: number): number =>
  totalMemory >= 36 * 1024 ** 3 ? 0.75 : 2 / 3

const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`

const OFF = "turn the small model off with llama use --small --off"

type Sized = Pick<ModelProfile, "id" | "size">

/** Why these two cannot run beside each other on a machine with this memory, or undefined. */
export function pairProblem(
  main: Sized,
  small: Sized,
  totalMemory: number
): string | undefined {
  if (main.id === small.id)
    return `${main.id} cannot be both the main and the small model; pick two different profiles, or ${OFF}`
  const needed = (main.size + small.size) * RESIDENT_FACTOR
  const share = gpuShare(totalMemory)
  const limit = totalMemory * share
  if (needed <= limit) return undefined
  return `${main.id} (${gb(main.size)} file) and ${small.id} (${gb(small.size)} file) do not fit in memory together: running both takes about ${gb(needed)}, and the limit is ${gb(limit)}, ${Math.round(share * 100)}% of this machine's memory. Choose a smaller profile, or ${OFF}`
}
