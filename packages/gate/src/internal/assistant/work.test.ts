import { afterEach, describe, expect, it, vi } from "vitest"
import { CLOSED_RULES, validateGateAssistantWorkPoll } from "@eido/schemas"
import { MAX_BODY_BYTES } from "../http"
import type { GateRequest, Reply } from "../http"
import {
  AWAY_AFTER_MS,
  createAssistantWork,
  MAX_ANSWER_BYTES,
  MAX_PENDING,
  MAX_PENDING_ASKS,
  MAX_PENDING_CHANGES,
  MAX_TEXTS_BYTES,
  workAccess,
  WorkUnavailable,
} from "./work"
import type { AssistantWork, WorkJob } from "./work"

const REPLIES: WorkJob = {
  kind: "reply_tracking",
  party: "claude",
  layers: [CLOSED_RULES],
}

let current: AssistantWork | undefined
afterEach(() => {
  current?.stop()
  current = undefined
})

function broker(pollWaitMs = 20, answerTimeoutMs = 1000): AssistantWork {
  current = createAssistantWork({ pollWaitMs, answerTimeoutMs })
  return current
}

function request(
  method: string,
  path: string,
  text?: string,
  query = new URLSearchParams(),
  closed?: AbortSignal
): GateRequest {
  return {
    method,
    path,
    query,
    ...(closed === undefined ? {} : { closed }),
    headers: {},
    body: () =>
      Promise.resolve(text === undefined ? { ok: false } : { ok: true, text }),
  }
}

async function routed(work: AssistantWork, req: GateRequest): Promise<Reply> {
  const reply = work.route(req)
  if (reply === undefined) throw new Error(`no route for ${req.path}`)
  return reply
}

type Job = { id: string; job: { kind: string } }

async function poll(
  work: AssistantWork,
  poller = "core-a",
  closed?: AbortSignal
): Promise<Job[]> {
  const query = new URLSearchParams({ poller })
  const reply = await routed(
    work,
    request("GET", "/assistant/work", undefined, query, closed)
  )
  expect(reply.status).toBe(200)
  return (reply.body as { jobs: Job[] }).jobs
}

function answer(work: AssistantWork, id: string, text?: string) {
  return routed(work, request("POST", `/assistant/work/${id}`, text))
}

/** A question, as ask_local puts it on the channel. */
const ASK: WorkJob = {
  kind: "ask",
  question: "q",
  party: "claude",
  layers: [{ edition: 1, dial: 0, groups: [], lines: [] }],
}

const CHANGES: WorkJob = {
  kind: "changes",
  areas: [{ area: "email" }],
  days: 30,
  limit: 50,
  party: "claude",
  layers: [CLOSED_RULES],
}

describe("the owner's rules on each poll", () => {
  const layers = [{ edition: 1, dial: 2, groups: [], lines: [] }]

  const told = (dial = 2) =>
    workAccess([{ edition: 1, dial, groups: [], lines: [] }], {
      terms: { health: ["scan"] },
      flags: [],
    })

  it("go with every answer, with jobs or with none", async () => {
    const work = createAssistantWork({ pollWaitMs: 5, access: () => told() })
    const asked = work.ask(REPLIES).catch(() => undefined)
    const heard = async () =>
      (await routed(work, request("GET", "/assistant/work"))).body
    expect(await heard()).toMatchObject({
      jobs: [{ job: REPLIES }],
      access: { layers, terms: [{ subject: "health", words: ["scan"] }] },
    })
    expect(await heard()).toEqual({ jobs: [], access: told() })
    work.stop()
    await asked
    // Nothing is read once the gate stops.
    expect(await heard()).toEqual({ jobs: [] })
  })

  it("reach a core that just started, or that they changed for, without the wait", async () => {
    let dial = 2
    const work = createAssistantWork({
      pollWaitMs: 60_000,
      access: () => told(dial),
    })
    const poller = (id: string) =>
      routed(
        work,
        request(
          "GET",
          "/assistant/work",
          undefined,
          new URLSearchParams({ poller: id })
        )
      )
    expect((await poller("core-a")).body).toEqual({ jobs: [], access: told(2) })
    expect((await poller("core-b")).body).toEqual({ jobs: [], access: told(2) })
    dial = 3
    expect((await poller("core-a")).body).toEqual({ jobs: [], access: told(3) })
    // Told once, it waits like any other poll.
    let answered = false
    const waiting = poller("core-a").then((reply) => {
      answered = true
      return reply
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(answered).toBe(false)
    work.stop()
    expect((await waiting).body).toEqual({ jobs: [] })
  })

  it("name the choice of conversations in force, and wake core for another one", async () => {
    let messages: string | undefined = "a".repeat(64)
    const work = createAssistantWork({
      pollWaitMs: 60_000,
      access: () =>
        workAccess(
          layers,
          { terms: {}, flags: [] },
          messages === undefined ? {} : { messages }
        ),
    })
    const heard = async () => {
      const reply = await routed(work, request("GET", "/assistant/work"))
      const checked = validateGateAssistantWorkPoll(reply.body)
      if (!checked.ok) throw new Error(checked.errors.join("; "))
      return checked.value.access
    }
    expect((await heard())?.messages).toBe(messages)
    messages = "b".repeat(64)
    expect((await heard())?.messages).toBe(messages)
    // One that does not verify is not named, and then core gives no text.
    messages = undefined
    expect(await heard()).toEqual({ layers, terms: [], patterns: [] })
    work.stop()
  })

  it("say since when they hold each time, and wake core only for another mail", async () => {
    const asked: string[] = []
    const mails: { at: string; ref: string }[] = []
    const work = createAssistantWork({
      pollWaitMs: 5,
      access: (asOf) => {
        asked.push(asOf)
        return workAccess(
          layers,
          { terms: {}, flags: [] },
          { unasked: { asOf, mails: [...mails] } }
        )
      },
    })
    const before = new Date().toISOString()
    const poll = async () => {
      const reply = await routed(work, request("GET", "/assistant/work"))
      const checked = validateGateAssistantWorkPoll(reply.body)
      if (!checked.ok) throw new Error(checked.errors.join("; "))
      return checked.value.access?.unasked
    }
    expect((await poll())?.asOf).toBe(asked[0])
    expect(before <= (asked[0] ?? "")).toBe(true)
    // Read twice: the same rules are no news, so the poll waited and read them again after.
    await poll()
    expect(asked).toHaveLength(3)
    mails.push({ at: before, ref: "sent-1" })
    expect((await poll())?.mails).toEqual(mails)
    expect(asked).toHaveLength(4)
  })

  it("leave out words the schema cannot take, so core still gets its jobs", () => {
    const told = (
      terms: Record<string, string[]>,
      flags: readonly string[] = []
    ) => workAccess(layers, { terms, flags })
    const access = told({
      ...Object.fromEntries(
        Array.from({ length: 60 }, (_, at) => [`subject ${String(at)}`, ["a"]])
      ),
      ["s".repeat(101)]: ["a"],
    })
    expect(access.terms).toHaveLength(50)
    const many = told({
      health: ["", "w".repeat(201), ...Array<string>(1200).fill("scan")],
    })
    expect(many.terms[0]?.words).toHaveLength(1000)
    const matching = told({}, ["project \\w+", "", "x".repeat(1001)])
    expect(matching.patterns).toEqual(["project \\w+"])
    for (const each of [access, many, matching])
      expect(
        validateGateAssistantWorkPoll({ jobs: [], access: each })
      ).toMatchObject({ ok: true })
  })
})

describe("the size of an answer", () => {
  it("lets item texts be as long as the schema allows, and holds other answers to less", async () => {
    const limits: (number | undefined)[] = []
    const work = broker()
    const answered = async (job: WorkJob) => {
      const asked = work.ask(job)
      const [taken] = await poll(work)
      await routed(work, {
        ...request("POST", `/assistant/work/${taken?.id ?? ""}`, "{}"),
        body: (limit) => {
          limits.push(limit)
          return Promise.resolve({ ok: true, text: "{}" })
        },
      })
      await asked
    }
    await answered({
      kind: "look_texts",
      items: [{ id: "m1", version: "v1", part: "every", cap: 0, hide: [] }],
    })
    await answered(REPLIES)
    await answered(CHANGES)
    await answered({ kind: "sources" })
    expect(limits).toEqual([
      MAX_TEXTS_BYTES,
      MAX_ANSWER_BYTES,
      MAX_TEXTS_BYTES,
      MAX_ANSWER_BYTES,
    ])
    const longest = JSON.stringify({
      items: Array.from({ length: 20 }, () => ({
        id: "\u0001".repeat(200),
        who: "\u0001".repeat(300),
        names: Array<string>(120).fill("\u0001".repeat(200)),
        when: "\u0001".repeat(40),
        about: "\u0001".repeat(500),
        text: "\u0001".repeat(40_000),
        summary: "\u0001".repeat(4_000),
        length: 100_000_000,
        later: true,
      })),
    })
    expect(Buffer.byteLength(longest)).toBeGreaterThan(MAX_BODY_BYTES)
    expect(Buffer.byteLength(longest)).toBeLessThan(MAX_TEXTS_BYTES)
  })
})

describe("assistant work channel", () => {
  it("hands a queued job to the next poll and resolves the ask with core's answer", async () => {
    const work = broker()
    const asked = work.ask(REPLIES)
    const jobs = await poll(work)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.job).toEqual(REPLIES)
    const id = jobs[0]?.id ?? ""
    const reply = await answer(work, id, '{"owed":1}')
    expect(reply).toEqual({ status: 200, body: {} })
    await expect(asked).resolves.toEqual({ owed: 1 })
  })

  it("answers an idle poll with no jobs once the wait ends", async () => {
    expect(await poll(broker(5))).toEqual([])
  })

  it("wakes a waiting poll when a job is queued", async () => {
    const work = broker(5_000)
    const waiting = poll(work)
    const asked = work.ask(REPLIES)
    const jobs = await waiting
    expect(jobs.map((job) => job.job.kind)).toEqual(["reply_tracking"])
    work.stop()
    await expect(asked).rejects.toThrow(WorkUnavailable)
  })

  it("hands each job out once", async () => {
    const work = broker()
    const asked = work.ask(REPLIES)
    expect(await poll(work)).toHaveLength(1)
    expect(await poll(work)).toEqual([])
    work.stop()
    await expect(asked).rejects.toThrow("the gate is stopping")
  })

  it("hands at most four jobs per poll", async () => {
    const work = broker()
    const asks = Array.from({ length: 5 }, () =>
      work.ask(REPLIES).catch(() => undefined)
    )
    expect(await poll(work)).toHaveLength(4)
    expect(await poll(work)).toHaveLength(1)
    work.stop()
    await Promise.all(asks)
  })

  it("refuses a job when too many wait", async () => {
    const work = broker()
    const asks = Array.from({ length: MAX_PENDING }, () =>
      work.ask(REPLIES).catch(() => undefined)
    )
    await expect(work.ask(REPLIES)).rejects.toThrow("too many requests wait")
    work.stop()
    await Promise.all(asks)
  })

  it("refuses a question while two wait, but still takes other jobs", async () => {
    const work = broker()
    const asks = Array.from({ length: MAX_PENDING_ASKS }, () =>
      work.ask(ASK).catch(() => undefined)
    )
    await expect(work.ask(ASK)).rejects.toThrow("too many questions wait")
    const other = work.ask(REPLIES).catch(() => undefined)
    const jobs = await poll(work)
    expect(jobs.map((entry) => entry.job.kind)).toEqual([
      "ask",
      "ask",
      "reply_tracking",
    ])
    work.stop()
    await Promise.all([...asks, other])
  })

  it("refuses a third catch-up request, but still takes other jobs", async () => {
    const work = broker()
    const asks = Array.from({ length: MAX_PENDING_CHANGES }, () =>
      work.ask(CHANGES).catch(() => undefined)
    )
    await expect(work.ask(CHANGES)).rejects.toThrow(
      "too many catch-up requests wait"
    )
    const other = work.ask({ kind: "sources" }).catch(() => undefined)
    expect((await poll(work)).map((entry) => entry.job.kind)).toEqual([
      "changes",
      "changes",
      "sources",
    ])
    work.stop()
    await Promise.all([...asks, other])
  })

  it("fails a job core does not answer in time, and refuses its late answer", async () => {
    const work = broker(20, 10)
    const asked = work.ask(REPLIES).catch((error: unknown) => error)
    const [job] = await poll(work)
    expect(await asked).toEqual(
      new WorkUnavailable("eido did not answer in time")
    )
    expect((await answer(work, job?.id ?? "", "{}")).status).toBe(404)
  })

  it("waits for one job as long as its own timeout, past the channel's", async () => {
    const work = broker(20, 10)
    const asked = work.ask(ASK, { timeoutMs: 1000 })
    const [job] = await poll(work)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(job?.job).toEqual(ASK)
    await answer(work, job?.id ?? "", '{"status":"answered","answer":"a"}')
    expect(await asked).toEqual({ status: "answered", answer: "a" })
  })

  it("refuses an answer to a job it has not handed out", async () => {
    const work = broker()
    const asked = work.ask(REPLIES).catch(() => undefined)
    const reply = await answer(
      work,
      "00000000-0000-4000-8000-000000000000",
      "{}"
    )
    expect(reply.status).toBe(404)
    work.stop()
    await asked
  })

  it("refuses an answer that is not JSON or is too large, and keeps the job open", async () => {
    const work = broker()
    const asked = work.ask(REPLIES)
    const [job] = await poll(work)
    const id = job?.id ?? ""
    expect((await answer(work, id, "not json")).status).toBe(400)
    const large = JSON.stringify({ pad: "x".repeat(MAX_ANSWER_BYTES) })
    expect((await answer(work, id, large)).status).toBe(413)
    expect((await answer(work, id)).status).toBe(413)
    expect((await answer(work, id, '{"failed":true}')).status).toBe(200)
    await expect(asked).resolves.toEqual({ failed: true })
  })

  it("drops a job that times out while its answer is read", async () => {
    const work = broker(20, 10)
    const asked = work.ask(REPLIES).catch((error: unknown) => error)
    const [job] = await poll(work)
    const slow: GateRequest = {
      ...request("POST", `/assistant/work/${job?.id ?? ""}`),
      body: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30))
        return { ok: true, text: "{}" }
      },
    }
    const reply = await routed(work, slow)
    expect(reply.status).toBe(404)
    expect(await asked).toEqual(
      new WorkUnavailable("eido did not answer in time")
    )
  })

  it("drops a waiting poll whose client went away, so a later poll gets the job", async () => {
    const work = broker(5_000)
    const gone = new AbortController()
    const dropped = poll(work, "core-a", gone.signal)
    gone.abort()
    expect(await dropped).toEqual([])
    const asked = work.ask(REPLIES)
    const jobs = await poll(work, "core-a")
    expect(jobs.map((job) => job.job.kind)).toEqual(["reply_tracking"])
    await answer(work, jobs[0]?.id ?? "", "{}")
    await expect(asked).resolves.toEqual({})
  })

  it("hands nothing to a poll whose client is already gone", async () => {
    const work = broker()
    const asked = work.ask(REPLIES)
    const gone = new AbortController()
    gone.abort()
    expect(await poll(work, "core-a", gone.signal)).toEqual([])
    expect((await poll(work, "core-a")).map((job) => job.job.kind)).toEqual([
      "reply_tracking",
    ])
    work.stop()
    await expect(asked).rejects.toThrow(WorkUnavailable)
  })

  it("hands a job again to a restarted core, and takes the new core's answer", async () => {
    const work = broker()
    const asked = work.ask(REPLIES)
    const first = await poll(work, "core-a")
    expect(first).toHaveLength(1)
    const again = await poll(work, "core-b")
    expect(again.map((job) => job.id)).toEqual(first.map((job) => job.id))
    expect(await poll(work, "core-b")).toEqual([])
    await answer(work, again[0]?.id ?? "", '{"owed":2}')
    await expect(asked).resolves.toEqual({ owed: 2 })
  })

  it("stops: fails waiting jobs, answers waiting polls and refuses new jobs", async () => {
    const work = broker(5_000)
    const waiting = poll(work)
    work.stop()
    expect(await waiting).toEqual([])
    expect(await poll(work)).toEqual([])
    await expect(work.ask(REPLIES)).rejects.toThrow("the gate is stopping")
  })

  it.each([
    ["GET", "/assistant/work/00000000-0000-4000-8000-000000000000"],
    ["POST", "/assistant/work"],
    ["POST", "/assistant/work/not-a-uuid"],
    ["POST", "/assistant/work/00000000-0000-4000-8000-00000000000A"],
    ["GET", "/status"],
  ])("leaves %s %s to the other routes", (method, path) => {
    expect(broker().route(request(method, path))).toBeUndefined()
  })
})

describe("a job for a core that may be away", () => {
  afterEach(() => {
    vi.useRealTimers()
  })
  const sources = (work: AssistantWork) =>
    work.ask({ kind: "sources" }, { timeoutMs: 5_000, unlessAway: true })

  it("waits for core just after the gate started, and fails at once when none has come", async () => {
    vi.useFakeTimers()
    const work = broker()
    vi.setSystemTime(Date.now() + AWAY_AFTER_MS)
    const early = sources(work)
    const [job] = await poll(work)
    const answered = await routed(
      work,
      request("POST", `/assistant/work/${job?.id ?? ""}`, '{"sources":[]}')
    )
    expect(answered.status).toBe(200)
    expect(await early).toEqual({ sources: [] })
    vi.setSystemTime(Date.now() + AWAY_AFTER_MS + 1)
    await expect(sources(work)).rejects.toThrow("core is away")
    // Other jobs still wait for it, as they did.
    const patient = work.ask(REPLIES)
    expect((await poll(work)).map(({ job: { kind } }) => kind)).toEqual([
      "reply_tracking",
    ])
    work.stop()
    await expect(patient).rejects.toThrow("the gate is stopping")
  }, 30_000)

  it("knows core by a poll that waits, however long, and by when the last one ended", async () => {
    vi.useFakeTimers()
    const work = broker(3 * AWAY_AFTER_MS)
    const waiting = poll(work)
    await vi.advanceTimersByTimeAsync(2 * AWAY_AFTER_MS)
    const asked = sources(work)
    expect((await waiting).map(({ job: { kind } }) => kind)).toEqual([
      "sources",
    ])
    // It took the job and went: the job ends at its own time.
    const late = expect(asked).rejects.toThrow("did not answer in time")
    await vi.advanceTimersByTimeAsync(5_000)
    await late
    await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS)
    await expect(sources(work)).rejects.toThrow("core is away")
  }, 30_000)
})
