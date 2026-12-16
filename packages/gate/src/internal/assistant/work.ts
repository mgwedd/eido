import { randomUUID } from "node:crypto"
import type { GateAssistantWorkPoll } from "@eido/schemas"
import { apiError, NOT_FOUND } from "../http"
import type { GateRequest, Reply } from "../http"

// The work channel between the remote assistant connector and core (#1337, ADR 0018 amendment).
// The gate never dials core (ADR 0003): core long-polls GET /assistant/work on the data-plane
// socket, computes each job from its own index, and answers it with POST /assistant/work/<id>.
// A job only names what to compute; the answer is checked by the tool that asked, against the
// kind's schema, before anything reaches the remote client. Nothing here is persisted: a gate
// restart drops every pending job, and the tool that asked reports that eido could not answer.

export type WorkJob = GateAssistantWorkPoll["jobs"][number]["job"]

/** The job could not be answered: no core is polling, too many jobs wait, or the gate stopped. */
export class WorkUnavailable extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WorkUnavailable"
  }
}

export type AssistantWork = {
  /**
   * Queues a job for core and resolves with core's answer body, unchecked. `timeoutMs` replaces
   * the channel's answer timeout for this job (a local-model answer takes longer than a count).
   */
  ask: (job: WorkJob, options?: { timeoutMs?: number }) => Promise<unknown>
  /** The data-plane routes; `undefined` for any other path. */
  route: (request: GateRequest) => Promise<Reply> | Reply | undefined
  /** Fails every pending job and answers every waiting poll; later jobs fail at once. */
  stop: () => void
}

export type WorkOptions = {
  /** How long a poll waits for a job before it answers with none. */
  pollWaitMs?: number
  /** How long a job waits for core's answer. */
  answerTimeoutMs?: number
}

/** Jobs waiting at once; a remote client cannot queue more than this. */
export const MAX_PENDING = 8
/** Jobs handed to core in one poll answer (the poll schema's maxItems). */
export const MAX_PER_POLL = 4
/** Core's answer body is aggregates and short subjects; anything larger is refused unread. */
export const MAX_ANSWER_BYTES = 64 * 1024

const ANSWER_PATH =
  /^\/assistant\/work\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

type Pending = {
  job: WorkJob
  handed: boolean
  timer: ReturnType<typeof setTimeout>
  resolve: (body: unknown) => void
  reject: (error: Error) => void
}

export function createAssistantWork(options: WorkOptions = {}): AssistantWork {
  const pollWaitMs = options.pollWaitMs ?? 25_000
  const answerTimeoutMs = options.answerTimeoutMs ?? 10_000
  const pending = new Map<string, Pending>()
  const waiters = new Set<() => void>()
  let stopped = false

  function wake(): void {
    for (const waiter of [...waiters]) waiter()
  }

  function take(): GateAssistantWorkPoll["jobs"] {
    const jobs: GateAssistantWorkPoll["jobs"] = []
    for (const [id, entry] of pending) {
      if (jobs.length === MAX_PER_POLL) break
      if (entry.handed) continue
      entry.handed = true
      jobs.push({ id, job: entry.job })
    }
    return jobs
  }

  function settle(id: string): Pending | undefined {
    const entry = pending.get(id)
    if (entry === undefined) return undefined
    clearTimeout(entry.timer)
    pending.delete(id)
    return entry
  }

  function ask(
    job: WorkJob,
    jobOptions: { timeoutMs?: number } = {}
  ): Promise<unknown> {
    if (stopped)
      return Promise.reject(new WorkUnavailable("the gate is stopping"))
    if (pending.size >= MAX_PENDING)
      return Promise.reject(new WorkUnavailable("too many requests wait"))
    return new Promise((resolve, reject) => {
      const id = randomUUID()
      const timer = setTimeout(() => {
        settle(id)?.reject(new WorkUnavailable("eido did not answer in time"))
      }, jobOptions.timeoutMs ?? answerTimeoutMs)
      pending.set(id, { job, handed: false, timer, resolve, reject })
      wake()
    })
  }

  async function poll(): Promise<Reply> {
    const ready = take()
    if (ready.length > 0 || stopped)
      return { status: 200, body: { jobs: ready } }
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        waiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, pollWaitMs)
      waiters.add(done)
    })
    return { status: 200, body: { jobs: stopped ? [] : take() } }
  }

  async function answer(request: GateRequest, id: string): Promise<Reply> {
    const entry = pending.get(id)
    if (entry === undefined || !entry.handed) return NOT_FOUND
    const body = await request.body()
    if (!body.ok || Buffer.byteLength(body.text) > MAX_ANSWER_BYTES)
      return apiError(413, "invalid_request", "answer too large")
    let parsed: unknown
    try {
      parsed = JSON.parse(body.text)
    } catch {
      return apiError(400, "invalid_request", "answer is not JSON")
    }
    // The job may have timed out while the body was read.
    const settled = settle(id)
    if (settled === undefined) return NOT_FOUND
    settled.resolve(parsed)
    return { status: 200, body: {} }
  }

  function route(request: GateRequest): Promise<Reply> | undefined {
    if (request.method === "GET" && request.path === "/assistant/work")
      return poll()
    const match = ANSWER_PATH.exec(request.path)
    if (request.method === "POST" && match?.[1] !== undefined)
      return answer(request, match[1])
    return undefined
  }

  function stop(): void {
    stopped = true
    for (const id of [...pending.keys()])
      settle(id)?.reject(new WorkUnavailable("the gate is stopping"))
    wake()
  }

  return { ask, route, stop }
}
