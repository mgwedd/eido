import { describe, expect, it } from "vitest"
import { validateStackTrial } from "./index"
import { trialCommit, trialReply, trialRequested } from "./stack-trial"

const COMMIT = "b".repeat(40)

describe("trialRequested", () => {
  it("is a trial for 1 and a live start for nothing", () => {
    expect(trialRequested({ EIDO_TRIAL: "1" })).toBe(true)
    expect(trialRequested({ EIDO_TRIAL: "" })).toBe(false)
    expect(trialRequested({})).toBe(false)
  })

  it.each(["true", "0", " 1", "yes"])(
    "refuses %j instead of starting live",
    (value) => {
      expect(() => trialRequested({ EIDO_TRIAL: value })).toThrow(
        "EIDO_TRIAL must be 1 or unset"
      )
    }
  )
})

describe("trialCommit", () => {
  it("gives a whole commit and nothing else", () => {
    expect(trialCommit({ EIDO_RUNNING_COMMIT: COMMIT })).toEqual({
      commit: COMMIT,
    })
    expect(trialCommit({ EIDO_RUNNING_COMMIT: "main" })).toEqual({})
    expect(trialCommit({})).toEqual({})
  })
})

describe("trialReply", () => {
  const trial = { ok: true, commit: COMMIT, schema: 35 }
  const HOST = "127.0.0.1:8791"

  it("answers GET /trial on its own address with a StackTrial", () => {
    const reply = trialReply(trial, HOST, {
      method: "GET",
      path: "/trial",
      host: HOST,
    })
    expect(reply).toEqual({ status: 200, body: trial })
    expect(validateStackTrial(reply.body).ok).toBe(true)
  })

  it.each([
    ["another path", { method: "GET", path: "/approvals", host: HOST }],
    ["another method", { method: "POST", path: "/trial", host: HOST }],
    [
      "a request serve forwarded",
      { method: "GET", path: "/trial", host: "mac.tail.example.invalid" },
    ],
    ["no Host", { method: "GET", path: "/trial", host: undefined }],
  ])("answers 503 to %s", (_name, request) => {
    const reply = trialReply(trial, HOST, request)
    expect(reply.status).toBe(503)
    expect(JSON.stringify(reply.body)).not.toContain(COMMIT)
  })
})
