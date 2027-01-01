import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  validateGateControlPrepared,
  validateGateLoginOptions,
  validateIntent,
} from "@eido/schemas"
import type {
  GateControlPrepared,
  StackUpdate,
  StackUpdateStart,
} from "@eido/schemas"
import { ASSISTANT_TOOLS } from "../assistant/tools"
import { verifyChain } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { verifyControlAssertion } from "../control-assertion"
import {
  MemoryControlStore,
  attachControlCheckpoint,
  computeSnapshot,
  controlTransaction,
} from "../control-checkpoint"
import { controlHandler, dataPlaneHandler } from "../routes"
import { PHONE_ROUTES, phoneHandler } from "../phone-routes"
import type { PhoneState } from "../phone-routes"
import type { Body, GateRequest, Handler, Reply } from "../http"
import { openControlDb } from "../control-db"
import { CHALLENGE_TTL_MS } from "../nonces"
import { recordUpdateEnd, watchUpdateEnd } from "../stack-update"
import {
  SupervisorRequestError,
  SupervisorUnavailableError,
} from "../supervisor-client"
import type { SupervisorClient } from "../supervisor-client"
import {
  WEBAUTHN,
  assertion,
  auditRows,
  deviceAssertion,
  setup,
  testAuthenticator,
  testDeviceKey,
} from "../test-fixtures"
import type { Setup, TestAuthenticator } from "../test-fixtures"

const HOST = "gate.example.invalid"
const START = new Date("2026-12-24T08:00:00.000Z")
const FROM = "a".repeat(40)
const COMMIT = "b".repeat(40)
const OTHER = "c".repeat(40)

type Offer = NonNullable<StackUpdate["offer"]>

const OFFER: Offer = {
  id: "o".repeat(43),
  from: FROM,
  commit: COMMIT,
  expiresAt: "2026-12-24T08:30:00.000Z",
  news: [],
  details: [],
  more: 0,
  databaseChanges: false,
  macSteps: [],
  testsNotRun: [],
}

let s: Setup
let state: PhoneState
let handler: Handler
let at: Date
let owner: TestAuthenticator
let update: StackUpdate
let asked: string[]
let started: StackUpdateStart[]
let startFails: Error | undefined

/** A supervisor that offers `update` and takes a start; everything else fails the test. */
function supervisor(): SupervisorClient {
  const unexpected = () => Promise.reject(new Error("unexpected call"))
  const answer = (name: string) => () => {
    asked.push(name)
    return Promise.resolve(update)
  }
  return {
    jobs: unexpected,
    start: unexpected,
    stop: unexpected,
    restart: unexpected,
    models: unexpected,
    useModel: unexpected,
    fetchModel: unexpected,
    settings: unexpected,
    writeSettings: unexpected,
    loginItem: unexpected,
    setLoginItem: unexpected,
    setup: unexpected,
    recordSetup: unexpected,
    changeSettings: unexpected,
    repair: unexpected,
    update: answer("update"),
    lookForUpdate: answer("look"),
    offerUpdateAgain: answer("again"),
    updateSeen: answer("seen"),
    startUpdate: (start) => {
      started.push(start)
      return startFails === undefined
        ? Promise.resolve(update)
        : Promise.reject(startFails)
    },
  }
}

async function call(
  method: string,
  path: string,
  options: { cookie?: string; body?: unknown } = {}
): Promise<Reply> {
  const body: Body = {
    ok: true,
    text: options.body === undefined ? "" : JSON.stringify(options.body),
  }
  const request: GateRequest = {
    method,
    path,
    query: new URLSearchParams(),
    headers: {
      host: HOST,
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...(method === "POST" ? { contentType: "application/json" } : {}),
    },
    body: () => Promise.resolve(body),
  }
  return handler(request)
}

function code(reply: Reply): unknown {
  return typeof reply.body === "object" &&
    reply.body !== null &&
    "code" in reply.body
    ? reply.body.code
    : undefined
}

function enrolIn(
  db: DatabaseSync,
  who: TestAuthenticator,
  kind: "passkey" | "device" = "passkey"
): void {
  controlTransaction(db, "roster", () =>
    db
      .prepare(
        "INSERT INTO credentials (credential_id, public_key, sign_count, created_at, kind) VALUES (?, ?, 0, ?, ?)"
      )
      .run(who.credentialId, who.publicKey, START.toISOString(), kind)
  )
}

async function signIn(): Promise<string> {
  const options = await call("POST", "/auth/login/options")
  const parsed = validateGateLoginOptions(options.body)
  if (!parsed.ok) throw new Error("login options do not match the schema")
  const reply = await call("POST", "/auth/login", {
    body: { assertion: assertion(owner, parsed.value.challenge) },
  })
  const raw = reply.headers?.["set-cookie"]
  const cookie = typeof raw === "string" ? raw : raw?.[0]
  if (typeof cookie !== "string") throw new Error("login refused")
  return cookie.split(";")[0] ?? ""
}

async function prepare(cookie: string): Promise<GateControlPrepared> {
  const reply = await call("POST", "/update/prepare", {
    cookie,
    body: { commit: COMMIT },
  })
  const parsed = validateGateControlPrepared(reply.body)
  if (!parsed.ok) throw new Error(`prepare refused: ${String(code(reply))}`)
  return parsed.value
}

const completion = (
  prepared: GateControlPrepared,
  signature = assertion(owner, prepared.challenge)
) => ({
  payload: prepared.payload,
  authorization: {
    id: prepared.id,
    nonce: prepared.nonce,
    assertion: signature,
  },
})

/** The update rows of the audit log, as `action target`. */
const updateRows = (db: DatabaseSync = s.db) =>
  auditRows(db)
    .filter((row) => row.action.startsWith("update."))
    .map((row) => `${row.action} ${row.target}`)

beforeEach(() => {
  s = setup()
  at = START
  owner = testAuthenticator()
  update = { daily: false, looking: false, offer: OFFER }
  asked = []
  started = []
  startFails = undefined
  state = {
    db: s.db,
    policy: s.policy,
    webAuthn: WEBAUTHN,
    supervisor: supervisor(),
  }
  handler = phoneHandler({
    gate: () => state,
    allowedHosts: [HOST],
    basePath: "",
    now: () => at,
  })
})

afterEach(() => {
  s.cleanup()
})

describe("approving an update", () => {
  it("prepares the exact offer, and hands the owner's signature on whole", async () => {
    enrolIn(s.db, owner)
    const cookie = await signIn()
    const prepared = await prepare(cookie)
    expect(prepared.target).toBe("stack_update:install")
    expect(prepared.payload).toBe(
      canonicalize({
        action: "update.install",
        commit: COMMIT,
        expiresAt: OFFER.expiresAt,
        from: FROM,
        offer: OFFER.id,
      })
    )
    const body = completion(prepared)
    const reply = await call("POST", "/update/complete", { cookie, body })
    expect(reply.status).toBe(202)
    expect(reply.body).toEqual(update)
    expect(started).toEqual([
      {
        payload: prepared.payload,
        approvalId: prepared.id,
        nonce: prepared.nonce,
        assertion: body.authorization.assertion,
      },
    ])
    expect(updateRows()).toEqual([`update.approved ${COMMIT}`])
    expect(verifyChain(s.db).ok).toBe(true)
  })

  it("hands on what the supervisor's own check accepts", async () => {
    enrolIn(s.db, owner)
    const cookie = await signIn()
    const body = completion(await prepare(cookie))
    await call("POST", "/update/complete", { cookie, body })
    const [start] = started
    if (start === undefined) throw new Error("nothing was started")
    const check = {
      webAuthn: WEBAUTHN,
      target: "stack_update:install",
      ...start,
      credential: { publicKey: owner.publicKey, kind: "passkey" },
    }
    expect(verifyControlAssertion(check).ok).toBe(true)
    expect(
      verifyControlAssertion({
        ...check,
        payload: start.payload.replace(COMMIT, OTHER),
      })
    ).toEqual({ ok: false, reason: "wrong_challenge" })
  })

  it("accepts a device key under its own type", async () => {
    const device = testDeviceKey()
    enrolIn(s.db, owner)
    enrolIn(s.db, device, "device")
    const cookie = await signIn()
    const prepared = await prepare(cookie)
    const reply = await call("POST", "/update/complete", {
      cookie,
      body: completion(prepared, deviceAssertion(device, prepared.challenge)),
    })
    expect(reply.status).toBe(202)
  })

  it("leaves the control checkpoint exactly as it was, so the version before still opens the database", async () => {
    const db = openControlDb(":memory:")
    const store = new MemoryControlStore()
    const checkpoint = attachControlCheckpoint(db, { store })
    state.db = db
    enrolIn(db, owner)
    const cookie = await signIn()
    const record = store.value
    const snapshot = payloadHash(computeSnapshot(db))
    const save = vi.spyOn(store, "save")
    const reply = await call("POST", "/update/complete", {
      cookie,
      body: completion(await prepare(cookie)),
    })
    recordUpdateEnd(db, {
      from: FROM,
      commit: COMMIT,
      result: "went_back",
      at: START.toISOString(),
      news: [],
      seen: false,
    })
    expect(reply.status).toBe(202)
    expect(updateRows(db)).toEqual([
      `update.approved ${COMMIT}`,
      `update.went_back ${COMMIT}`,
    ])
    expect(payloadHash(computeSnapshot(db))).toBe(snapshot)
    expect(store.value).toBe(record)
    expect(save).not.toHaveBeenCalled()
    checkpoint.close()
    // What the version before does when it starts on this file: load the record and compare.
    const again = attachControlCheckpoint(db, { store })
    expect(again.denied()).toBeUndefined()
    again.close()
    db.close()
  })
})

describe("refusing an update", () => {
  /** Sends `body` with a session and expects a refusal that starts nothing. */
  async function refused(
    cookie: string,
    body: unknown,
    status: number,
    expected: string
  ) {
    const reply = await call("POST", "/update/complete", { cookie, body })
    expect([reply.status, code(reply)]).toEqual([status, expected])
    expect(started).toEqual([])
    expect(updateRows()).not.toContain(`update.approved ${COMMIT}`)
  }

  it("needs the session on every update route", async () => {
    enrolIn(s.db, owner)
    const prepared = await prepare(await signIn())
    asked = []
    const routes = PHONE_ROUTES.filter((route) =>
      route.path.startsWith("/update")
    )
    expect(routes.map((route) => `${route.method} ${route.path}`)).toEqual([
      "GET /update",
      "POST /update/look",
      "POST /update/again",
      "POST /update/seen",
      "POST /update/prepare",
      "POST /update/complete",
    ])
    for (const route of routes) {
      const reply = await call(route.method, route.path, {
        body: completion(prepared),
      })
      expect([route.path, reply.status, code(reply)]).toEqual([
        route.path,
        401,
        "unauthenticated",
      ])
    }
    expect(asked).toEqual([])
    expect(started).toEqual([])
  })

  it("refuses a completion without a signature", async () => {
    enrolIn(s.db, owner)
    const cookie = await signIn()
    const prepared = await prepare(cookie)
    await refused(cookie, { payload: prepared.payload }, 400, "invalid_request")
  })

  it("refuses the same signature a second time", async () => {
    enrolIn(s.db, owner)
    const cookie = await signIn()
    const body = completion(await prepare(cookie))
    expect(
      (await call("POST", "/update/complete", { cookie, body })).status
    ).toBe(202)
    const again = await call("POST", "/update/complete", { cookie, body })
    expect([again.status, code(again)]).toEqual([403, "verification_failed"])
    expect(started).toHaveLength(1)
    expect(updateRows()).toEqual([
      `update.approved ${COMMIT}`,
      `update.refused ${COMMIT}`,
    ])
  })

  it("refuses a signature after the offer ran out, and a prepare too", async () => {
    enrolIn(s.db, owner)
    const cookie = await signIn()
    const body = completion(await prepare(cookie))
    at = new Date(OFFER.expiresAt)
    await refused(cookie, body, 404, "not_found")
    expect(updateRows()).toEqual([`update.refused ${COMMIT}`])
    const reply = await call("POST", "/update/prepare", {
      cookie,
      body: { commit: COMMIT },
    })
    expect([reply.status, code(reply)]).toEqual([404, "not_found"])
  })

  it("refuses an approval that waited too long, and says to ask again", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: START })
    try {
      enrolIn(s.db, owner)
      const cookie = await signIn()
      const body = completion(await prepare(cookie))
      vi.setSystemTime(START.getTime() + CHALLENGE_TTL_MS + 1)
      const reply = await call("POST", "/update/complete", { cookie, body })
      expect([reply.status, code(reply)]).toEqual([409, "stale"])
      expect(JSON.stringify(reply.body)).toContain("ask for it again")
      expect(started).toEqual([])
      expect(updateRows()).toEqual([`update.refused ${COMMIT}`])
    } finally {
      vi.useRealTimers()
    }
  })

  it("refuses an edited payload, even one the supervisor offers by now", async () => {
    enrolIn(s.db, owner)
    const cookie = await signIn()
    const body = completion(await prepare(cookie))
    const edited = { ...body, payload: body.payload.replace(COMMIT, OTHER) }
    await refused(cookie, edited, 404, "not_found")
    update = { ...update, offer: { ...OFFER, commit: OTHER } }
    await refused(cookie, edited, 403, "verification_failed")
  })

  it("refuses when the supervisor offers another commit, or nothing", async () => {
    enrolIn(s.db, owner)
    const cookie = await signIn()
    const body = completion(await prepare(cookie))
    for (const offer of [{ ...OFFER, commit: OTHER }, undefined]) {
      update = {
        daily: false,
        looking: false,
        ...(offer === undefined ? {} : { offer }),
      }
      await refused(cookie, body, 404, "not_found")
      const reply = await call("POST", "/update/prepare", {
        cookie,
        body: { commit: COMMIT },
      })
      expect([reply.status, code(reply)]).toEqual([404, "not_found"])
    }
    expect(updateRows()).toEqual([
      `update.refused ${OTHER}`,
      "update.refused stack_update",
    ])
  })

  it("refuses a signature by a revoked key", async () => {
    const spare = testAuthenticator()
    enrolIn(s.db, owner)
    enrolIn(s.db, spare)
    const cookie = await signIn()
    const prepared = await prepare(cookie)
    s.db
      .prepare("UPDATE credentials SET revoked_at = ? WHERE credential_id = ?")
      .run(START.toISOString(), spare.credentialId)
    await refused(
      cookie,
      completion(prepared, assertion(spare, prepared.challenge)),
      403,
      "verification_failed"
    )
  })

  it("refuses a device key that signs as a browser, and a passkey that signs as a device", async () => {
    const device = testDeviceKey()
    enrolIn(s.db, owner)
    enrolIn(s.db, device, "device")
    const cookie = await signIn()
    const prepared = await prepare(cookie)
    for (const signature of [
      assertion(device, prepared.challenge),
      deviceAssertion(owner, prepared.challenge),
    ])
      await refused(
        cookie,
        completion(prepared, signature),
        403,
        "verification_failed"
      )
  })

  it("refuses a prepare for a commit that is not a commit, and a body that is not JSON", async () => {
    enrolIn(s.db, owner)
    const cookie = await signIn()
    for (const [path, body] of [
      ["/update/prepare", { commit: "main" }],
      ["/update/prepare", undefined],
      ["/update/complete", undefined],
    ] as const) {
      const reply = await call("POST", path, {
        cookie,
        ...(body === undefined ? {} : { body }),
      })
      expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    }
  })
})

describe("what the supervisor answers", () => {
  it("relays the update, a look, a second try and the news that was seen", async () => {
    enrolIn(s.db, owner)
    const cookie = await signIn()
    expect(await call("GET", "/update", { cookie })).toMatchObject({
      status: 200,
      body: update,
    })
    const look = await call("POST", "/update/look", { cookie, body: {} })
    const again = await call("POST", "/update/again", { cookie, body: {} })
    const seen = await call("POST", "/update/seen", { cookie, body: {} })
    expect([look.status, again.status, seen.status]).toEqual([202, 200, 200])
    expect(asked).toEqual(["update", "look", "again", "seen"])
  })

  it.each([
    [new SupervisorRequestError(404, "not_found", "x"), 404, "not_found"],
    [
      new SupervisorRequestError(400, "invalid_body", "x"),
      403,
      "verification_failed",
    ],
    [new SupervisorRequestError(409, "busy", "x"), 503, "busy"],
    [
      new SupervisorRequestError(501, "unsupported", "x"),
      501,
      "unsupported_platform",
    ],
    [new SupervisorRequestError(500, "failed", "x"), 502, "supervisor_failed"],
  ])("audits its refusal to start: %s", async (error, status, expected) => {
    enrolIn(s.db, owner)
    const cookie = await signIn()
    startFails = error
    const reply = await call("POST", "/update/complete", {
      cookie,
      body: completion(await prepare(cookie)),
    })
    expect([reply.status, code(reply)]).toEqual([status, expected])
    expect(updateRows()).toEqual([
      `update.approved ${COMMIT}`,
      `update.refused ${COMMIT}`,
    ])
  })

  it.each([
    [new SupervisorUnavailableError("x")],
    [new SupervisorRequestError(202, "bad_response", "x")],
  ])(
    "does not say that nothing started when the answer was lost: %s",
    async (error) => {
      enrolIn(s.db, owner)
      const cookie = await signIn()
      startFails = error
      const reply = await call("POST", "/update/complete", {
        cookie,
        body: completion(await prepare(cookie)),
      })
      expect([reply.status, reply.body]).toEqual([202, update])
      expect(started).toHaveLength(1)
      expect(updateRows()).toEqual([`update.approved ${COMMIT}`])
    }
  )

  it("answers 503 when no supervisor runs, or it does not answer", async () => {
    enrolIn(s.db, owner)
    const cookie = await signIn()
    const prepared = await prepare(cookie)
    const down = supervisor()
    down.update = () => Promise.reject(new SupervisorUnavailableError("x"))
    for (const client of [undefined, down]) {
      if (client === undefined) delete state.supervisor
      else state.supervisor = client
      for (const [method, path, body] of [
        ["GET", "/update", undefined],
        ["POST", "/update/prepare", { commit: COMMIT }],
        ["POST", "/update/complete", completion(prepared)],
      ] as const) {
        const reply = await call(method, path, { cookie, body })
        expect([path, reply.status, code(reply)]).toEqual([
          path,
          503,
          "supervisor_unavailable",
        ])
      }
    }
    expect(started).toEqual([])
  })
})

describe("no agent can start an update", () => {
  const paths = [
    ["GET", "/update"],
    ["POST", "/update/look"],
    ["POST", "/update/again"],
    ["POST", "/update/seen"],
    ["POST", "/update/start"],
    ["POST", "/update/prepare"],
    ["POST", "/update/complete"],
  ] as const

  it.each(paths)(
    "answers 404 for %s %s on the data-plane and control sockets",
    async (method, path) => {
      const gate = () => ({
        db: s.db,
        policy: s.policy,
        webAuthn: WEBAUTHN,
        supervisor: supervisor(),
      })
      const request: GateRequest = {
        method,
        path,
        query: new URLSearchParams(),
        headers: { contentType: "application/json" },
        body: () => Promise.resolve({ ok: true, text: "{}" }),
      }
      for (const socket of [
        dataPlaneHandler(gate),
        controlHandler(gate, () => at),
      ]) {
        const reply = await socket(request)
        expect([reply.status, code(reply)]).toEqual([404, "not_found"])
      }
      expect(asked).toEqual([])
      expect(started).toEqual([])
    }
  )
})

describe("what Claude is offered", () => {
  it("has no tool that names an update of eido, and no such intent", () => {
    const offered = JSON.stringify(
      ASSISTANT_TOOLS.map(({ name, title, description, inputSchema }) => ({
        name,
        title,
        description,
        inputSchema,
      }))
    )
    expect(offered).toContain("propose_things_update")
    expect(offered).not.toMatch(
      /stack_update|update\.install|update_install|\/update\b|updates? (of )?eido/i
    )
    for (const kind of ["stack.update", "update.install", "eido.update"])
      expect(validateIntent({ kind, args: { commit: COMMIT } }).ok).toBe(false)
  })
})

describe("recording how an update ended", () => {
  const last = (
    result: NonNullable<StackUpdate["last"]>["result"],
    ended = START.toISOString()
  ): NonNullable<StackUpdate["last"]> => ({
    from: FROM,
    commit: COMMIT,
    result,
    at: ended,
    news: [],
    seen: false,
  })

  it("writes one row for one end, and another for the next", () => {
    recordUpdateEnd(s.db, last("went_back"))
    recordUpdateEnd(s.db, { ...last("went_back"), seen: true })
    recordUpdateEnd(s.db, last("installed", "2026-12-24T09:00:00.000Z"))
    expect(updateRows()).toEqual([
      `update.went_back ${COMMIT}`,
      `update.installed ${COMMIT}`,
    ])
  })

  it("writes nothing for an update that changed no version", () => {
    recordUpdateEnd(s.db, undefined)
    recordUpdateEnd(s.db, last("nothing_changed"))
    recordUpdateEnd(s.db, last("stuck"))
    expect(updateRows()).toEqual([])
  })

  /** Watches a supervisor that gives `answers` in turn, then repeats the last. */
  function watch(answers: (StackUpdate | Error)[], giveUpMs = 1000) {
    let calls = 0
    const logged: string[] = []
    const stop = watchUpdateEnd({
      supervisor: {
        update: () => {
          const answer = answers[Math.min(calls, answers.length - 1)]
          calls += 1
          return answer === undefined || answer instanceof Error
            ? Promise.reject(answer ?? new Error("no answer"))
            : Promise.resolve(answer)
        },
      },
      db: s.db,
      log: (event) => logged.push(event),
      pollMs: 1,
      giveUpMs,
    })
    return { stop, calls: () => calls, logged }
  }

  it("asks until the supervisor is up and the update has ended", async () => {
    const watched = watch([
      new SupervisorUnavailableError("x"),
      {
        daily: false,
        looking: false,
        run: {
          commit: COMMIT,
          phase: "starting",
          startedAt: START.toISOString(),
        },
        last: last("went_back", "2026-12-01T00:00:00.000Z"),
      },
      { daily: false, looking: false, last: last("installed") },
    ])
    await vi.waitFor(() =>
      expect(updateRows()).toEqual([`update.installed ${COMMIT}`])
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(watched.calls()).toBe(3)
    watched.stop()
  })

  it("gives up after its time, and stops at once when the gate closes", async () => {
    const given = watch([new SupervisorUnavailableError("x")], 5)
    await vi.waitFor(() => expect(given.calls()).toBe(5))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(given.calls()).toBe(5)
    const stopped = watch([
      { daily: false, looking: false, last: last("installed") },
    ])
    stopped.stop()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(stopped.calls()).toBe(1)
    expect(updateRows()).toEqual([])
  })

  it("logs a row it could not write and lets the gate run on", async () => {
    s.db.exec(
      "CREATE TRIGGER no_more BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'full'); END"
    )
    const watched = watch([
      { daily: false, looking: false, last: last("installed") },
    ])
    await vi.waitFor(() =>
      expect(watched.logged).toEqual(["update_end_not_recorded"])
    )
    watched.stop()
  })
})
