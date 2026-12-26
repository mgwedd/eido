import { randomUUID } from "node:crypto"
import type {
  GateAccessInForce,
  GateAccessRules,
  GateAssistantWorkPoll,
  SensitiveWords,
} from "@eido/schemas"
import { apiError, NOT_FOUND } from "../http"
import type { GateRequest, Reply } from "../http"

// The work channel between the remote assistant connector and core (#1337, ADR 0018 amendment).
// The gate never dials core (ADR 0003): core long-polls GET /assistant/work on the data-plane
// socket, computes each job from its own index, and answers it with POST /assistant/work/<id>.
// A job only names what to compute; the answer is checked by the tool that asked, against the
// kind's schema, before anything reaches the remote client. Nothing here is persisted: a gate
// restart drops every pending job, and the tool that asked reports that eido could not answer.
// Core names itself on each poll (`?poller=<id>`, one id per core process). A job handed to one
// poller is handed again when a different poller asks, because only a restarted core polls under
// a new id and the old one took the job down with it. A poll whose client goes away takes nothing.

export type WorkJob = GateAssistantWorkPoll["jobs"][number]["job"]

/** The job could not be answered: no core is polling, too many jobs wait, or the gate stopped. */
export class WorkUnavailable extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WorkUnavailable"
  }
}

type AskOptions = { timeoutMs?: number; unlessAway?: true }

export type AssistantWork = {
  /**
   * Queues a job for core and resolves with core's answer body, unchecked. `timeoutMs` replaces
   * the channel's answer timeout for this job (a local-model answer takes longer than a count).
   * `unlessAway` fails the job at once when core has not asked for work lately.
   */
  ask: (job: WorkJob, options?: AskOptions) => Promise<unknown>
  /** The data-plane routes; `undefined` for any other path. */
  route: (request: GateRequest) => Promise<Reply> | Reply | undefined
  /** Fails every pending job and answers every waiting poll; later jobs fail at once. */
  stop: () => void
}

export type WorkOptions = {
  /**
   * Read for every poll answer, with the time the read began; `undefined` leaves core with what it
   * last heard.
   */
  access?: (asOf: string) => GateAccessInForce | undefined
  /** How long a poll waits for a job before it answers with none. */
  pollWaitMs?: number
  /** How long a job waits for core's answer. */
  answerTimeoutMs?: number
}

/**
 * Core asks for work again as soon as a poll is answered, and within five seconds when one failed.
 * One that has not for this long is not running.
 */
export const AWAY_AFTER_MS = 10_000

/**
 * Jobs waiting at once; a remote client cannot queue more than this. It leaves room for what the
 * tools may ask together: two questions, two looks, the three texts jobs of a catch-up call, and
 * the short jobs beside them.
 */
export const MAX_PENDING = 12
/**
 * Ask jobs waiting at once. Each holds the local model for up to a minute, so a remote client's
 * questions cannot fill MAX_PENDING and starve the quicker jobs.
 */
export const MAX_PENDING_ASKS = 2
/**
 * Changes jobs waiting at once. Each can have the local model judge many items, so they cannot
 * hold it from everything else either.
 */
export const MAX_PENDING_CHANGES = 2
/** The most of one kind that may wait, and what one more is told. */
const MOST_WAITING: Partial<Record<WorkJob["kind"], [number, string]>> = {
  ask: [MAX_PENDING_ASKS, "too many questions wait"],
  changes: [MAX_PENDING_CHANGES, "too many catch-up requests wait"],
}
/** Jobs handed to core in one poll answer (the poll schema's maxItems). */
export const MAX_PER_POLL = 4
/** Core's answer body is aggregates and short subjects; anything larger is refused unread. */
export const MAX_ANSWER_BYTES = 64 * 1024
/**
 * The answers that hold many items, which only the gate reads: the text of up to 20, or what
 * changed, where a to-do comes whole. It fits the longest texts answer the schema allows: about
 * 69,000 characters an item, each at most six bytes as JSON.
 */
export const MAX_TEXTS_BYTES = 8 * 1024 * 1024
const LONG_ANSWERS: readonly WorkJob["kind"][] = ["look_texts", "changes"]

/** What the poll's schema takes of the owner's words. */
const MAX_SUBJECTS = 50
const MAX_WORDS = 1000
const MAX_SUBJECT_LENGTH = 100
const MAX_WORD_LENGTH = 200
/** And of their patterns. */
const MAX_PATTERNS = 50
const MAX_PATTERN_LENGTH = 1000

/**
 * The rules in force and what makes a text sensitive to the owner, as every poll answer carries
 * them, so core can prepare only what some party could be given. Core decides nothing by them. What
 * the schema cannot take is left out, since one long word must not stop core from taking jobs.
 * `messages` names the choice of conversations in force (`choiceInForce`).
 */
export function workAccess(
  layers: readonly GateAccessRules[],
  { terms, flags }: SensitiveWords,
  {
    unasked,
    messages,
    written = [],
  }: Pick<GateAccessInForce, "unasked" | "messages" | "written"> = {}
): GateAccessInForce {
  const fits = (text: string, most: number): boolean =>
    text !== "" && text.length <= most
  return {
    layers: [...layers],
    terms: Object.entries(terms)
      .filter(([subject]) => fits(subject, MAX_SUBJECT_LENGTH))
      .slice(0, MAX_SUBJECTS)
      .map(([subject, words]) => ({
        subject,
        words: words
          .filter((word) => fits(word, MAX_WORD_LENGTH))
          .slice(0, MAX_WORDS),
      })),
    patterns: flags
      .filter((pattern) => fits(pattern, MAX_PATTERN_LENGTH))
      .slice(0, MAX_PATTERNS),
    ...(messages === undefined ? {} : { messages }),
    ...(written.length === 0 ? {} : { written }),
    ...(unasked === undefined ? {} : { unasked }),
  }
}

/** What makes the rules news to core. The time of the list alone does not. */
const newsIn = ({ unasked, ...access }: GateAccessInForce): string =>
  JSON.stringify([access, unasked?.mails])

const NO_JOBS: Reply = { status: 200, body: { jobs: [] } }
/** Core processes to remember; only one runs, and one that restarts is a new one. */
const MAX_POLLERS = 4

const ANSWER_PATH =
  /^\/assistant\/work\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

type Pending = {
  job: WorkJob
  /** The poller the job was handed to, or null while it waits for one. */
  handedTo: string | null
  timer: ReturnType<typeof setTimeout>
  resolve: (body: unknown) => void
  reject: (error: Error) => void
}

export function createAssistantWork(options: WorkOptions = {}): AssistantWork {
  const pollWaitMs = options.pollWaitMs ?? 25_000
  const answerTimeoutMs = options.answerTimeoutMs ?? 10_000
  const pending = new Map<string, Pending>()
  const waiters = new Set<() => void>()
  /** The rules each poller last heard, as text. */
  const heard = new Map<string, string>()
  let stopped = false
  /** When core last asked for work, or this channel opened. */
  let heardAt = Date.now()

  function wake(): void {
    for (const waiter of [...waiters]) waiter()
  }

  function take(poller: string): GateAssistantWorkPoll["jobs"] {
    const jobs: GateAssistantWorkPoll["jobs"] = []
    for (const [id, entry] of pending) {
      if (jobs.length === MAX_PER_POLL) break
      if (entry.handedTo === poller) continue
      entry.handedTo = poller
      jobs.push({ id, job: entry.job })
    }
    return jobs
  }

  const accessNow = (): GateAccessInForce | undefined =>
    options.access?.(new Date().toISOString())

  /** An answer to a poll, with the rules in force; a gate that stops has none to read. */
  function handed(
    poller: string,
    jobs: GateAssistantWorkPoll["jobs"],
    access = stopped ? undefined : accessNow()
  ): Reply {
    if (access === undefined) return { status: 200, body: { jobs } }
    heard.delete(poller)
    heard.set(poller, newsIn(access))
    for (const old of [...heard.keys()].slice(0, -MAX_POLLERS))
      heard.delete(old)
    const body: GateAssistantWorkPoll = { jobs, access }
    return { status: 200, body }
  }

  function settle(id: string): Pending | undefined {
    const entry = pending.get(id)
    if (entry === undefined) return undefined
    clearTimeout(entry.timer)
    pending.delete(id)
    return entry
  }

  const away = (): boolean =>
    waiters.size === 0 && Date.now() - heardAt > AWAY_AFTER_MS

  function ask(job: WorkJob, jobOptions: AskOptions = {}): Promise<unknown> {
    if (stopped)
      return Promise.reject(new WorkUnavailable("the gate is stopping"))
    if (jobOptions.unlessAway === true && away())
      return Promise.reject(new WorkUnavailable("core is away"))
    if (pending.size >= MAX_PENDING)
      return Promise.reject(new WorkUnavailable("too many requests wait"))
    const [most, tooMany] = MOST_WAITING[job.kind] ?? [MAX_PENDING, ""]
    if (
      [...pending.values()].filter((entry) => entry.job.kind === job.kind)
        .length >= most
    )
      return Promise.reject(new WorkUnavailable(tooMany))
    return new Promise((resolve, reject) => {
      const id = randomUUID()
      const timer = setTimeout(() => {
        settle(id)?.reject(new WorkUnavailable("eido did not answer in time"))
      }, jobOptions.timeoutMs ?? answerTimeoutMs)
      pending.set(id, { job, handedTo: null, timer, resolve, reject })
      wake()
    })
  }

  async function poll(poller: string, closed?: AbortSignal): Promise<Reply> {
    // A function, so the check after the wait reads the state then, not the narrowed one.
    const over = (): boolean => stopped || closed?.aborted === true
    if (over()) return NO_JOBS
    heardAt = Date.now()
    const access = accessNow()
    const ready = take(poller)
    // A core that just started, or that rules changed for, hears them now and not after the wait.
    const news = access !== undefined && heard.get(poller) !== newsIn(access)
    if (ready.length > 0 || news) return handed(poller, ready, access)
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        waiters.delete(done)
        heardAt = Date.now()
        closed?.removeEventListener("abort", done)
        resolve()
      }
      const timer = setTimeout(done, pollWaitMs)
      waiters.add(done)
      closed?.addEventListener("abort", done, { once: true })
    })
    // A client that went away takes nothing: its reply would go to a dead socket.
    return over() ? NO_JOBS : handed(poller, take(poller))
  }

  async function answer(request: GateRequest, id: string): Promise<Reply> {
    const entry = pending.get(id)
    if (entry === undefined || entry.handedTo === null) return NOT_FOUND
    const most = LONG_ANSWERS.includes(entry.job.kind)
      ? MAX_TEXTS_BYTES
      : MAX_ANSWER_BYTES
    const body = await request.body(most)
    if (!body.ok || Buffer.byteLength(body.text) > most)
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
      return poll(request.query.get("poller") ?? "", request.closed)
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
