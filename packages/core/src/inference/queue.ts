import type { CompleteOptions, ModelClient } from "./types"

// One Mac serves everything, so every caller of the model client goes through this queue: at most
// one job runs at a time, also when a second, smaller llama-server runs beside the main one, since
// the two share its GPU and memory. Foreground work (asks, approvals) is picked before a remote
// assistant's questions (#1338), and those before background work (sync, extraction, digests).
//
// A running background job usually finishes first. Only when a foreground job has waited
// `STOP_GRACE_MS` behind it is it stopped, by the abort signal of its model call, which closes the
// connection and frees the server's slot. It goes back to the front of its lane and starts over,
// so its caller sees one normal result. A job is stopped at most `MAX_STOPS` times and then runs
// to its end. Foreground and assistant jobs are never stopped. Because a stopped job runs again,
// a background job must have no effects of its own: it asks the model, and its caller saves.
//
// The queue is in memory only; durable backlog state lives in the sync cursors.

/** How long a foreground job waits for the running background job to finish before stopping it. */
export const STOP_GRACE_MS = 2_000

/** How often one background job can be stopped before it runs to its end. */
export const MAX_STOPS = 2

/**
 * How long after a foreground job no background job starts, so none slips in between two steps of
 * one question only to be stopped again. It counts from the last foreground job and never longer.
 */
export const FOREGROUND_HOLD_MS = 1_000

export type Lane = "foreground" | "assistant" | "background"

export interface RunOptions {
  /** Aborting removes a still-queued job, which rejects with `AbortError`. A running job is not interrupted. */
  signal?: AbortSignal
  /** The client the job gets in place of the queue's own (`localOnly`). */
  client?: ModelClient
}

export interface QueueOptions {
  /** Default `STOP_GRACE_MS`. */
  stopGraceMs?: number
  /** Default `MAX_STOPS`. */
  maxStops?: number
  /** Default `FOREGROUND_HOLD_MS`. */
  foregroundHoldMs?: number
  /** Hears how long a job waited and when one is stopped: lanes and numbers, never content. */
  log?: (event: string, fields: Readonly<Record<string, string>>) => void
}

/** How `runBatched` and `splitIntoBatches` bound each model input. */
export interface BatchPlan<I> {
  /** Estimated tokens for one item. Must be a finite number of at least 0. */
  tokensOf(item: I): number
  /** Upper bound for a batch's summed tokens; configuration supplies it, never above the client budget. */
  maxBatchTokens: number
  /** Optional cap on items per batch. */
  maxBatchItems?: number
}

export interface BatchedResult<I, O> {
  /** One entry per executed batch, in input order. */
  batches: { items: I[]; output: O }[]
  /** Items that alone exceed `maxBatchTokens`. Never truncated and never sent to the model. */
  oversize: I[]
}

export interface InferenceQueue {
  run<T>(
    lane: Lane,
    job: (client: ModelClient) => Promise<T>,
    opts?: RunOptions
  ): Promise<T>
  /** Background lane only: one job per batch, so foreground work runs between batches. */
  runBatched<I, O>(
    items: I[],
    plan: BatchPlan<I>,
    job: (batch: I[], client: ModelClient) => Promise<O>,
    opts?: RunOptions
  ): Promise<BatchedResult<I, O>>
  readonly pending: Record<Lane, number>
}

function abortError(): Error {
  const error = new Error("The inference job was aborted")
  error.name = "AbortError"
  return error
}

/**
 * Greedy, order-preserving split. A batch holds at most `maxBatchTokens` and `maxBatchItems`;
 * an item that alone exceeds `maxBatchTokens` goes to `oversize` instead of any batch.
 */
export function splitIntoBatches<I>(
  items: readonly I[],
  plan: BatchPlan<I>
): { batches: I[][]; oversize: I[] } {
  const { maxBatchTokens, maxBatchItems } = plan
  if (!Number.isFinite(maxBatchTokens) || maxBatchTokens <= 0) {
    throw new RangeError("maxBatchTokens must be a positive number")
  }
  if (
    maxBatchItems !== undefined &&
    (!Number.isInteger(maxBatchItems) || maxBatchItems < 1)
  ) {
    throw new RangeError("maxBatchItems must be an integer of at least 1")
  }

  const batches: I[][] = []
  const oversize: I[] = []
  let current: I[] = []
  let currentTokens = 0

  for (const item of items) {
    const tokens = plan.tokensOf(item)
    if (!Number.isFinite(tokens) || tokens < 0) {
      throw new RangeError("tokensOf must return a finite number of at least 0")
    }
    if (tokens > maxBatchTokens) {
      oversize.push(item)
      continue
    }
    const full =
      current.length > 0 &&
      (currentTokens + tokens > maxBatchTokens ||
        (maxBatchItems !== undefined && current.length >= maxBatchItems))
    if (full) {
      batches.push(current)
      current = []
      currentTokens = 0
    }
    current.push(item)
    currentTokens += tokens
  }
  if (current.length > 0) batches.push(current)
  return { batches, oversize }
}

interface Entry {
  lane: Lane
  queuedAt: number
  /** How often this job has been stopped. */
  stops: number
  /** Runs the job once. A stopped job puts itself back at the front of its lane. */
  start: (stop: AbortSignal) => Promise<void>
}

/**
 * `client` for one run of a background job: every call also ends on `stop`. `onStopped` hears that
 * a call failed because of the stop, and not because of the caller's own signal.
 */
function stoppable(
  client: ModelClient,
  stop: AbortSignal,
  onStopped: () => void
): ModelClient {
  return {
    async complete(req, opts) {
      const own = opts?.signal
      const callOpts: CompleteOptions = {
        ...opts,
        signal: own === undefined ? stop : AbortSignal.any([own, stop]),
      }
      try {
        // A job between two calls when it is stopped does not start the next one.
        stop.throwIfAborted()
        return await client.complete(req, callOpts)
      } catch (error) {
        if (stop.aborted && own?.aborted !== true) onStopped()
        throw error
      }
    },
  }
}

export function createInferenceQueue(
  client: ModelClient,
  options: QueueOptions = {}
): InferenceQueue {
  const graceMs = options.stopGraceMs ?? STOP_GRACE_MS
  const maxStops = options.maxStops ?? MAX_STOPS
  const holdMs = options.foregroundHoldMs ?? FOREGROUND_HOLD_MS
  const { log } = options
  const lanes: Record<Lane, Entry[]> = {
    foreground: [],
    assistant: [],
    background: [],
  }
  let running: { entry: Entry; stop: AbortController } | undefined
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let holdTimer: ReturnType<typeof setTimeout> | undefined
  let holdUntil = 0

  const waited = (entry: Entry): number =>
    Math.round(performance.now() - entry.queuedAt)

  /**
   * Sets the timer that stops the running background job once the first waiting foreground job has
   * waited the grace period. Called whenever either of them changes, so a foreground job that is
   * cancelled in time, or a background job that ends in time, leaves nothing to stop.
   */
  function armStop(): void {
    clearTimeout(graceTimer)
    const waiting = lanes.foreground[0]
    if (
      waiting === undefined ||
      running === undefined ||
      running.entry.lane !== "background" ||
      running.entry.stops >= maxStops ||
      running.stop.signal.aborted
    )
      return
    const { entry, stop } = running
    graceTimer = setTimeout(
      () => {
        entry.stops += 1
        log?.("inference.background_stopped", {
          waitMs: String(waited(waiting)),
          stops: String(entry.stops),
        })
        stop.abort()
      },
      Math.max(0, waiting.queuedAt + graceMs - performance.now())
    )
  }

  function next(): Entry | undefined {
    const first = lanes.foreground.shift() ?? lanes.assistant.shift()
    if (first !== undefined || lanes.background.length === 0) return first
    const held = holdUntil - performance.now()
    if (held <= 0) return lanes.background.shift()
    clearTimeout(holdTimer)
    holdTimer = setTimeout(pump, held)
    return undefined
  }

  function pump(): void {
    if (running !== undefined) return
    const entry = next()
    if (entry === undefined) return
    const stop = new AbortController()
    running = { entry, stop }
    if (entry.lane !== "background")
      log?.("inference.queue_wait", {
        lane: entry.lane,
        waitMs: String(waited(entry)),
      })
    void entry.start(stop.signal).then(() => {
      running = undefined
      if (entry.lane === "foreground") holdUntil = performance.now() + holdMs
      pump()
      armStop()
    })
  }

  /** `run`, with `onFailure` called when the job itself fails, before the next job can start. */
  function submit<T>(
    lane: Lane,
    job: (client: ModelClient) => Promise<T>,
    opts?: RunOptions,
    onFailure?: (error: unknown) => void
  ): Promise<T> {
    const signal = opts?.signal
    const jobClient = opts?.client ?? client
    if (signal?.aborted === true) return Promise.reject(abortError())

    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        // The listener is removed when the job starts, so the entry is still queued here.
        lanes[lane].splice(lanes[lane].indexOf(entry), 1)
        reject(abortError())
        armStop()
      }
      const entry: Entry = {
        lane,
        queuedAt: performance.now(),
        stops: 0,
        start: async (stop) => {
          signal?.removeEventListener("abort", onAbort)
          let stopped = false
          const given =
            lane === "background"
              ? stoppable(jobClient, stop, () => {
                  stopped = true
                })
              : jobClient
          const outcome = Promise.resolve().then(() => job(given))
          let failure: { error: unknown } | undefined
          try {
            await outcome
          } catch (error) {
            failure = { error }
          }
          if (stopped) {
            if (signal?.aborted === true) {
              // The caller gave up while the job was being stopped.
              reject(abortError())
              return
            }
            lanes[lane].unshift(entry)
            signal?.addEventListener("abort", onAbort, { once: true })
            return
          }
          if (failure !== undefined) onFailure?.(failure.error)
          // Resolving with the job's promise passes its rejection through unchanged.
          resolve(outcome)
        },
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      lanes[lane].push(entry)
      pump()
      armStop()
    })
  }

  function run<T>(
    lane: Lane,
    job: (client: ModelClient) => Promise<T>,
    opts?: RunOptions
  ): Promise<T> {
    return submit(lane, job, opts)
  }

  async function runBatched<I, O>(
    items: I[],
    plan: BatchPlan<I>,
    job: (batch: I[], client: ModelClient) => Promise<O>,
    opts?: RunOptions
  ): Promise<BatchedResult<I, O>> {
    const { batches, oversize } = splitIntoBatches(items, plan)

    // A failed or aborted run cancels its own batches that are still queued.
    const own = new AbortController()
    const outer = opts?.signal
    const relay = (): void => {
      own.abort()
    }
    if (outer?.aborted === true) own.abort()
    outer?.addEventListener("abort", relay, { once: true })

    let failure: { error: unknown } | undefined
    try {
      const done = await Promise.all(
        batches.map((batch) =>
          submit(
            "background",
            async (c) => ({ items: batch, output: await job(batch, c) }),
            {
              signal: own.signal,
              ...(opts?.client === undefined ? {} : { client: opts.client }),
            },
            (error) => {
              // Cancel the queued batches before the queue can start the next one. Their
              // AbortErrors reject first, so keep the real failure to report instead.
              failure ??= { error }
              own.abort()
            }
          )
        )
      )
      return { batches: done, oversize }
    } catch (error) {
      throw failure === undefined ? error : failure.error
    } finally {
      outer?.removeEventListener("abort", relay)
    }
  }

  return {
    run,
    runBatched,
    get pending() {
      return {
        foreground: lanes.foreground.length,
        assistant: lanes.assistant.length,
        background: lanes.background.length,
      }
    },
  }
}

/**
 * The queue's lanes and order, with every job handed `local` in place of the queue's own client.
 * A caller whose content must stay on the Mac (#1338) uses this view: a signed assignment can
 * send a task kind to a remote bucket through the routed client, never through this one.
 */
export function localOnly(
  queue: InferenceQueue,
  local: ModelClient
): InferenceQueue {
  return {
    run: (lane, job, opts) => queue.run(lane, job, { ...opts, client: local }),
    runBatched: (items, plan, job, opts) =>
      queue.runBatched(items, plan, job, { ...opts, client: local }),
    get pending() {
      return queue.pending
    },
  }
}
