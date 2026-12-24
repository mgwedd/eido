import { generateKeyPairSync, sign } from "node:crypto"
import type { CoreApiVoiceTurnResponse } from "@eido/schemas"
import { describe, expect, test } from "vitest"
import type { VoiceTurnCaller } from "../ask/voice"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import { ROLE_COOKIE, createCallerRole, createRoleGuard } from "./caller-role"
import { createApiHandler } from "./handler"
import type { ApiDeps } from "./handler"
import { voiceTurnRoute } from "./voice-turn-route"

const SECRET_QUESTION = "Did Avery Quill pay the harbour invoice?"
const ANSWER: CoreApiVoiceTurnResponse = {
  status: "answered",
  spoken: "Avery paid it on Monday.",
}

interface Harness {
  calls: [string, VoiceTurnCaller][]
  logs: unknown[][]
  post: (body: unknown, cookie?: string, method?: string) => Promise<Response>
}

function harness(
  extra: Partial<ApiDeps> = {},
  turn: (t: string) => Promise<CoreApiVoiceTurnResponse> = () =>
    Promise.resolve(ANSWER)
): Harness {
  const calls: Harness["calls"] = []
  const logs: unknown[][] = []
  const handle = createApiHandler({
    profile: createProfileStore(openIndex(":memory:"), {
      audit: () => Promise.resolve(),
    }),
    allowedHosts: ["core.test"],
    voiceTurn: (transcript, caller) => {
      calls.push([transcript, caller])
      return turn(transcript)
    },
    log: (...args) => {
      logs.push(args)
    },
    ...extra,
  })
  return {
    calls,
    logs,
    post: (body, cookie, method = "POST") =>
      handle(
        new Request("http://core.test/voice/turn", {
          method,
          headers: {
            "content-type": "application/json",
            ...(cookie === undefined ? {} : { cookie }),
          },
          ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
        })
      ),
  }
}

describe("POST /voice/turn", () => {
  test("answers with the turn's response, as the owner in single-owner mode", async () => {
    const h = harness()
    const response = await h.post({ transcript: `  ${SECRET_QUESTION} ` })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      status: "answered",
      spoken: "Avery paid it on Monday.",
    })
    expect(h.calls).toEqual([
      [SECRET_QUESTION, { role: "owner", readOnly: false }],
    ])
  })

  test("passes readOnly through", async () => {
    const h = harness()
    await h.post({ transcript: SECRET_QUESTION, readOnly: true })
    expect(h.calls).toEqual([
      [SECRET_QUESTION, { role: "owner", readOnly: true }],
    ])
  })

  test("logs the route and outcome only, never the transcript or answer", async () => {
    const h = harness()
    await h.post({ transcript: SECRET_QUESTION })
    expect(h.logs).toEqual([
      ["voice.turn", { route: "/voice/turn", outcome: "answered" }],
    ])
  })

  test.each([
    ["a missing transcript", {}],
    ["a blank transcript", { transcript: "   " }],
    ["an over-long transcript", { transcript: "a".repeat(2001) }],
    ["an unknown field", { transcript: "hi", write: true }],
  ])("returns 422 for %s without running a turn", async (_name, body) => {
    const h = harness()
    const response = await h.post(body)
    expect(response.status).toBe(422)
    expect(h.calls).toEqual([])
    expect(h.logs).toEqual([
      ["voice.turn", { route: "/voice/turn", outcome: "invalid" }],
    ])
  })

  test("answers 405 to GET", async () => {
    const response = await harness().post(undefined, undefined, "GET")
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("POST")
  })

  test("answers 404 when no voice turn is configured", async () => {
    const response = await harness({ voiceTurn: undefined }).post({
      transcript: SECRET_QUESTION,
    })
    expect(response.status).toBe(404)
  })

  test("answers 503 with a generic message when the turn fails, and logs no error text", async () => {
    const h = harness({}, () =>
      Promise.reject(new Error(`model choked on ${SECRET_QUESTION}`))
    )
    const response = await h.post({ transcript: SECRET_QUESTION })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: { code: "busy", message: "voice is temporarily unavailable" },
    })
    expect(h.logs).toEqual([
      ["voice.turn", { route: "/voice/turn", outcome: "failed" }, "warn"],
    ])
  })
})

describe("POST /voice/turn with a role key", () => {
  const web = generateKeyPairSync("ed25519")
  const stranger = generateKeyPairSync("ed25519")

  function cookie(role: "owner" | "assistant", key = web.privateKey): string {
    const payload = Buffer.from(
      JSON.stringify({
        sub: `auth0|${role}`,
        role,
        permissions: ["ask:query"],
        exp: Date.now() / 1000 + 600,
      })
    ).toString("base64url")
    const signature = sign(null, Buffer.from(payload), key)
    return `${ROLE_COOKIE}=${payload}.${signature.toString("base64url")}`
  }

  const guarded = (): Harness =>
    harness({
      roleGuard: createRoleGuard(web.publicKey),
      callerRole: createCallerRole(web.publicKey),
    })

  test("refuses a turn with no role assertion", async () => {
    const h = guarded()
    const response = await h.post({ transcript: SECRET_QUESTION })
    expect(response.status).toBe(401)
    expect(h.calls).toEqual([])
  })

  test("refuses a forged owner assertion", async () => {
    const h = guarded()
    const response = await h.post(
      { transcript: SECRET_QUESTION },
      cookie("owner", stranger.privateKey)
    )
    expect(response.status).toBe(401)
    expect(h.calls).toEqual([])
  })

  test.each([
    ["owner", "owner"],
    ["assistant", "assistant"],
  ] as const)("runs a %s's turn as the %s", async (role, expected) => {
    const h = guarded()
    await h.post({ transcript: SECRET_QUESTION }, cookie(role))
    expect(h.calls).toEqual([
      [SECRET_QUESTION, { role: expected, readOnly: false }],
    ])
  })
})

describe("voiceTurnRoute", () => {
  test("hands the role it is given to the turn", async () => {
    const calls: VoiceTurnCaller[] = []
    const result = await voiceTurnRoute(
      (_t, caller) => {
        calls.push(caller)
        return Promise.resolve(ANSWER)
      },
      { transcript: "hi" },
      "assistant",
      () => undefined,
      new AbortController().signal
    )
    expect(result).toEqual({ ok: true, body: ANSWER })
    expect(calls).toEqual([{ role: "assistant", readOnly: false }])
  })

  test("a caller that goes away stops the turn, which is not logged as a failure", async () => {
    const gone = new AbortController()
    const lines: unknown[] = []
    const result = voiceTurnRoute(
      (_t, _caller, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("stopped"))
          })
        }),
      { transcript: "hi" },
      "owner",
      (...line) => lines.push(line),
      gone.signal
    )
    gone.abort()
    expect(await result).toEqual({ ok: false, code: "stopped" })
    expect(lines).toEqual([
      ["voice.turn", { route: "/voice/turn", outcome: "stopped" }],
    ])
  })
})
