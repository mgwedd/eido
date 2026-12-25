import { afterEach, describe, expect, it } from "vitest"
import type { GateRequest, Reply } from "../http"
import {
  createAssistantWork,
  MAX_ANSWER_BYTES,
  MAX_PENDING,
  MAX_PENDING_ASKS,
  WorkUnavailable,
} from "./work"
import type { AssistantWork } from "./work"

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

describe("assistant work channel", () => {
  it("hands a queued job to the next poll and resolves the ask with core's answer", async () => {
    const work = broker()
    const asked = work.ask({ kind: "reply_tracking" })
    const jobs = await poll(work)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.job).toEqual({ kind: "reply_tracking" })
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
    const asked = work.ask({ kind: "reply_tracking" })
    const jobs = await waiting
    expect(jobs.map((job) => job.job.kind)).toEqual(["reply_tracking"])
    work.stop()
    await expect(asked).rejects.toThrow(WorkUnavailable)
  })

  it("hands each job out once", async () => {
    const work = broker()
    const asked = work.ask({ kind: "reply_tracking" })
    expect(await poll(work)).toHaveLength(1)
    expect(await poll(work)).toEqual([])
    work.stop()
    await expect(asked).rejects.toThrow("the gate is stopping")
  })

  it("hands at most four jobs per poll", async () => {
    const work = broker()
    const asks = Array.from({ length: 5 }, () =>
      work.ask({ kind: "reply_tracking" }).catch(() => undefined)
    )
    expect(await poll(work)).toHaveLength(4)
    expect(await poll(work)).toHaveLength(1)
    work.stop()
    await Promise.all(asks)
  })

  it("refuses a job when too many wait", async () => {
    const work = broker()
    const asks = Array.from({ length: MAX_PENDING }, () =>
      work.ask({ kind: "reply_tracking" }).catch(() => undefined)
    )
    await expect(work.ask({ kind: "reply_tracking" })).rejects.toThrow(
      "too many requests wait"
    )
    work.stop()
    await Promise.all(asks)
  })

  it("refuses a question while two wait, but still takes other jobs", async () => {
    const work = broker()
    const asks = Array.from({ length: MAX_PENDING_ASKS }, () =>
      work.ask({ kind: "ask", question: "q" }).catch(() => undefined)
    )
    await expect(work.ask({ kind: "ask", question: "q" })).rejects.toThrow(
      "too many questions wait"
    )
    const other = work.ask({ kind: "reply_tracking" }).catch(() => undefined)
    const jobs = await poll(work)
    expect(jobs.map((entry) => entry.job.kind)).toEqual([
      "ask",
      "ask",
      "reply_tracking",
    ])
    work.stop()
    await Promise.all([...asks, other])
  })

  it("counts a mail summary as a question, since both hold the local model", async () => {
    const work = broker()
    const asks = Array.from({ length: MAX_PENDING_ASKS }, () =>
      work.ask({ kind: "ask", question: "q" }).catch(() => undefined)
    )
    await expect(
      work.ask({ kind: "mail_summary", subject: "venue" })
    ).rejects.toThrow("too many questions wait")
    const other = work
      .ask({ kind: "needs_attention", limit: 5 })
      .catch(() => undefined)
    expect((await poll(work)).map((entry) => entry.job.kind)).toEqual([
      "ask",
      "ask",
      "needs_attention",
    ])
    work.stop()
    await Promise.all([...asks, other])
  })

  it("fails a job core does not answer in time, and refuses its late answer", async () => {
    const work = broker(20, 10)
    const asked = work
      .ask({ kind: "reply_tracking" })
      .catch((error: unknown) => error)
    const [job] = await poll(work)
    expect(await asked).toEqual(
      new WorkUnavailable("eido did not answer in time")
    )
    expect((await answer(work, job?.id ?? "", "{}")).status).toBe(404)
  })

  it("waits for one job as long as its own timeout, past the channel's", async () => {
    const work = broker(20, 10)
    const asked = work.ask({ kind: "ask", question: "q" }, { timeoutMs: 1000 })
    const [job] = await poll(work)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(job?.job).toEqual({ kind: "ask", question: "q" })
    await answer(work, job?.id ?? "", '{"status":"answered","answer":"a"}')
    expect(await asked).toEqual({ status: "answered", answer: "a" })
  })

  it("refuses an answer to a job it has not handed out", async () => {
    const work = broker()
    const asked = work.ask({ kind: "reply_tracking" }).catch(() => undefined)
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
    const asked = work.ask({ kind: "reply_tracking" })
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
    const asked = work
      .ask({ kind: "reply_tracking" })
      .catch((error: unknown) => error)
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
    const asked = work.ask({ kind: "reply_tracking" })
    const jobs = await poll(work, "core-a")
    expect(jobs.map((job) => job.job.kind)).toEqual(["reply_tracking"])
    await answer(work, jobs[0]?.id ?? "", "{}")
    await expect(asked).resolves.toEqual({})
  })

  it("hands nothing to a poll whose client is already gone", async () => {
    const work = broker()
    const asked = work.ask({ kind: "reply_tracking" })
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
    const asked = work.ask({ kind: "reply_tracking" })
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
    await expect(work.ask({ kind: "reply_tracking" })).rejects.toThrow(
      "the gate is stopping"
    )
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
