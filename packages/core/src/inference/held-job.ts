import type { InferenceQueue, Lane } from "./queue"
import type { ModelClient } from "./types"

// Several model calls in one job on the queue, for work that has to wait for something else in
// between. An AI outside eido can take a minute to answer, and the Mac's model must not stand idle
// for it: the work gives its job back before it waits, and gets a new one with its next model call.

export interface HeldJob {
  /** Takes a job with its first call, and keeps it until `end`. */
  client: ModelClient
  /** Waits for a job, unless one is held. */
  take: () => Promise<void>
  /** Gives the job back, so that the next one in the queue can start. The next call takes another. */
  end: () => void
}

type Held = { client: ModelClient; release: () => void }

export function holdJob(queue: InferenceQueue, lane: Lane): HeldJob {
  let held: Promise<Held> | undefined
  const take = (): Promise<Held> => {
    held ??= new Promise<Held>((resolve, reject) => {
      queue
        .run(
          lane,
          (client) =>
            new Promise<void>((release) => {
              resolve({ client, release })
            })
        )
        .catch(reject)
    })
    return held
  }
  return {
    client: {
      complete: async (request, options) =>
        (await take()).client.complete(request, options),
    },
    take: async () => {
      await take()
    },
    end: () => {
      const ended = held
      held = undefined
      // One that never got its job has nothing to give back.
      ended?.then(
        ({ release }) => release(),
        () => undefined
      )
    },
  }
}

/** Runs `work` with a job of its own, which is given back when the work ends however it ends. */
export async function withJob<T>(
  queue: InferenceQueue,
  lane: Lane,
  work: (job: HeldJob) => Promise<T>
): Promise<T> {
  const job = holdJob(queue, lane)
  try {
    return await work(job)
  } finally {
    job.end()
  }
}
