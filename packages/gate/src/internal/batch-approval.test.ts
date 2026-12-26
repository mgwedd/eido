import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
import {
  INTENT_KINDS,
  validateGateBatchDecisionResult,
  validateGateNotRunList,
  validateGatePendingIntentList,
} from "@eido/schemas"
import type { ConnectorManifest, Intent } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { issueNonce } from "./approvals"
import { verifyChain } from "./audit"
import { batchEligible } from "./batch-kinds"
import { createExecutor } from "./executor"
import type { ExecutionResult } from "./executor"
import type { GateRequest, Handler, Reply } from "./http"
import { propose } from "./intents"
import { saveList } from "./mail-sort/lists"
import { phoneHandler } from "./phone-routes"
import type { PhoneState } from "./phone-routes"
import { SESSION_COOKIE, startSession } from "./sessions"
import {
  MAIL_OPS,
  THINGS_OPS,
  WEBAUTHN,
  assertion,
  auditRows,
  manifest,
  sample,
  setup,
  signedPin,
  testAuthenticator,
} from "./test-fixtures"
import type { Setup, TestAuthenticator } from "./test-fixtures"
import { withState } from "./things/fake-things.test-support"
import type { ThingsScriptRunner } from "./things/runner"
import { THINGS_WRITERS, createThingsTransport } from "./things/things-writers"
import { batchApprovalChallenge } from "./webauthn"

const HOST = "gate.example.invalid"
const NOW = new Date("2026-10-19T08:00:00.000Z")

let s: Setup
let state: PhoneState
let auth: TestAuthenticator
let cookie: string

const thingsManifest: ConnectorManifest = {
  ...manifest("things", THINGS_OPS),
  auth: { type: "macos-automation", scopes: ["write"] },
  egress: { hosts: [] },
}

beforeEach(() => {
  s = setup([thingsManifest, manifest("mail", MAIL_OPS)])
  state = { db: s.db, policy: s.policy, webAuthn: WEBAUTHN }
  auth = testAuthenticator()
  s.db
    .prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
    )
    .run(auth.credentialId, auth.publicKey, NOW.toISOString())
  cookie = `${SESSION_COOKIE}=${startSession(s.db, auth.credentialId, NOW).token}`
})

afterEach(() => {
  s.cleanup()
})

type Execute = (id: string) => Promise<ExecutionResult>

function handler(execute?: Execute, batchReplyMs?: number): Handler {
  return phoneHandler({
    gate: () => state,
    allowedHosts: [HOST],
    basePath: "",
    now: () => NOW,
    execute,
    batchReplyMs,
  })
}

async function send(
  to: Handler,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  session: string | null = cookie
): Promise<Reply> {
  const request: GateRequest = {
    method,
    path,
    query: new URLSearchParams(),
    headers: {
      host: HOST,
      ...(session === null ? {} : { cookie: session }),
      ...(method === "POST" ? { contentType: "application/json" } : {}),
    },
    body: () =>
      Promise.resolve({
        ok: true,
        text: body === undefined ? "" : JSON.stringify(body),
      }),
  }
  return to(request)
}

function pending(
  kind: Intent["kind"] = "things.complete_todo",
  extra: { injection?: { reasons: ["fence-tag"] } } = {}
): string {
  const result = propose(s.db, s.policy, {
    intent: sample(kind),
    origin: "proactive",
    ...extra,
  })
  if (!result.ok || result.state !== "pending") {
    throw new Error(`fixture ${kind} did not land pending`)
  }
  return result.intentId
}

/** A waiting `email.sort` of one message in this connector's inbox. */
function pendingSort(connector: string): string {
  const { listSha256 } = saveList(
    s.db,
    {
      connector,
      uidValidity: null,
      groups: [{ messages: [{ id: "m1", from: "shop@example.com" }] }],
    },
    NOW
  )
  const intent = sample("email.sort") as Extract<Intent, { kind: "email.sort" }>
  const result = propose(s.db, s.policy, {
    intent: { ...intent, connector, args: { ...intent.args, listSha256 } },
    origin: "reactive",
  })
  if (!result.ok) throw new Error(result.errors.join("; "))
  return result.intentId
}

type Item = { intentId: string; nonce: string; payloadHash: string }

function prepare(intentId: string): Item {
  const prepared = issueNonce(s.db, intentId)
  if (!prepared.ok) throw new Error(`prepare refused: ${prepared.code}`)
  return prepared
}

const three = (): Item[] =>
  [
    pending("things.complete_todo"),
    pending("things.schedule_todo"),
    pending("things.update_todo"),
  ].map(prepare)

/** The challenge as the device builds it, without the gate's canonicalize. */
function deviceBatch(items: readonly Item[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "eido.approval-batch.v1",
        items.map((i) => [i.payloadHash, i.intentId, i.nonce]),
      ])
    )
    .digest("base64url")
}

/** A batch request whose assertion was signed over `signedOver`, naming `named`. */
function request(named: readonly Item[], signedOver = named) {
  return {
    items: named.map(({ intentId, nonce }) => ({ intentId, nonce })),
    assertion: assertion(auth, deviceBatch(signedOver), { signCount: 1 }),
  }
}

const ok: Execute = () =>
  Promise.resolve({ ok: true } as unknown as ExecutionResult)

const states = (items: readonly Item[]) =>
  items.map((item) =>
    String(
      s.db.prepare("SELECT state FROM intents WHERE id=?").get(item.intentId)?.[
        "state"
      ]
    )
  )

const approvalRows = () =>
  s.db
    .prepare(
      "SELECT intent_id, bundle_hash, decision, signature, nonce, sign_count FROM approvals ORDER BY rowid"
    )
    .all()

const actions = () => auditRows(s.db).map((row) => row.action)

const post = (to: Handler, body: unknown) =>
  send(to, "POST", "/approvals/batch/decision", body)

describe("batch approval challenge", () => {
  it("matches the shared vectors the web also builds", () => {
    const file: unknown = JSON.parse(
      readFileSync(
        createRequire(import.meta.url).resolve(
          "@eido/schemas/vectors/approval-batch-challenge-vectors.json"
        ),
        "utf8"
      )
    )
    const { vectors } = file as {
      vectors: { id: string; items: Item[]; challenge: string }[]
    }
    for (const vector of vectors) {
      expect(
        batchApprovalChallenge(vector.items).toString("base64url"),
        vector.id
      ).toBe(vector.challenge)
    }
  })

  it("lists only to-do, reminder and event changes, and clearing an inbox", () => {
    expect(
      INTENT_KINDS.filter((kind) => batchEligible(kind, null)).sort()
    ).toEqual([
      "apple.event_create",
      "apple.event_update",
      "apple.reminder_complete",
      "apple.reminder_create",
      "email.sort",
      "things.add_project",
      "things.add_todo",
      "things.cancel_todo",
      "things.complete_todo",
      "things.schedule_todo",
      "things.update_todo",
    ])
  })
})

describe("POST /approvals/batch/decision", () => {
  it("approves every item with one assertion and runs them in order", async () => {
    const items = three()
    const ran: string[] = []
    const reply = await post(
      handler((id) => {
        ran.push(id)
        return ok(id)
      }),
      request(items)
    )
    expect(reply.status).toBe(200)
    expect(validateGateBatchDecisionResult(reply.body).ok).toBe(true)
    expect(reply.body).toEqual({
      state: "approved",
      nudge: false,
      items: items.map((i) => ({
        intentId: i.intentId,
        execution: "executed",
      })),
    })
    expect(ran).toEqual(items.map((i) => i.intentId))
    expect(states(items)).toEqual(["approved", "approved", "approved"])
    expect(approvalRows()).toEqual(
      items.map((i) => ({
        intent_id: i.intentId,
        bundle_hash: i.payloadHash,
        decision: "approved",
        signature: expect.any(String) as string,
        nonce: i.nonce,
        sign_count: 1,
      }))
    )
    expect(new Set(approvalRows().map((r) => r["signature"])).size).toBe(1)
    expect(actions().filter((a) => a === "approval.batch")).toHaveLength(1)
    expect(verifyChain(s.db).ok).toBe(true)
  })

  it("writes rows the executor accepts, one Things write per item", async () => {
    const items = three()
    const runner = vi.fn<ThingsScriptRunner>(
      withState(() => Promise.resolve("Hf7rPQ6kxxKx5Y2gqaUJr7\n"))
    )
    const executor = createExecutor(
      s.db,
      THINGS_WRITERS,
      createThingsTransport(runner)
    )
    const reply = await post(
      handler((id) => executor.execute(id)),
      request(items)
    )
    expect(reply.body).toMatchObject({
      items: items.map(() => ({ execution: "executed" })),
    })
    expect(
      runner.mock.calls.filter(([script]) => script !== "read-item-state")
    ).toHaveLength(3)
    expect(states(items)).toEqual(["executed", "executed", "executed"])
  })

  it("needs the session", async () => {
    const items = three()
    const reply = await send(
      handler(ok),
      "POST",
      "/approvals/batch/decision",
      request(items),
      null
    )
    expect(reply.status).toBe(401)
    expect(states(items)).toEqual(["pending", "pending", "pending"])
  })

  it("counts a batch once toward the approval nudge", async () => {
    state.nudge = { threshold: 1, windowMs: 60_000 }
    const items = three()
    const reply = await post(handler(ok), request(items))
    expect(reply.body).toMatchObject({ nudge: false })
  })

  it.each([
    ["one item", (items: Item[]) => items.slice(0, 1)],
    ["eleven items", (items: Item[]) => Array(11).fill(items[0]) as Item[]],
  ])("refuses %s as malformed", async (_name, pick) => {
    const items = three()
    const reply = await post(handler(ok), request(pick(items)))
    expect(reply.status).toBe(400)
    expect(states(items)).toEqual(["pending", "pending", "pending"])
  })

  /** Every refusal below: nothing approved, nothing run, the reply names the item. */
  async function refused(
    items: Item[],
    body: unknown,
    expected: { status: number; reason: string; intentId?: string },
    before = states(items)
  ) {
    const execute = vi.fn(ok)
    const rows = approvalRows()
    const reply = await post(handler(execute), body)
    expect(reply.status).toBe(expected.status)
    expect(reply.body).toEqual({
      code: "batch_refused",
      reason: expected.reason,
      ...(expected.intentId === undefined
        ? {}
        : { intentId: expected.intentId }),
      message: expect.any(String) as string,
    })
    expect(execute).not.toHaveBeenCalled()
    expect(states(items)).toEqual(before)
    expect(approvalRows()).toEqual(rows)
  }

  it("refuses a batch holding a kind that is approved on its own", async () => {
    const items = [...three(), prepare(pending("email.send"))]
    await refused(items, request(items), {
      status: 409,
      reason: "ineligible",
      intentId: items[3]?.intentId,
    })
    expect(actions()).toContain("approval.batch_refused.ineligible")
  })

  it("refuses a batch holding an injection-flagged item", async () => {
    const items = [
      prepare(pending()),
      prepare(
        pending("things.cancel_todo", {
          injection: { reasons: ["fence-tag"] },
        })
      ),
    ]
    await refused(items, request(items), {
      status: 409,
      reason: "ineligible",
      intentId: items[1]?.intentId,
    })
  })

  it.each([
    ["a to-do after it", [0, 1, 2]],
    ["a to-do before it", [2, 0, 1]],
  ])("refuses clearing two inboxes with %s", async (_name, order) => {
    signedPin(s.db, manifest("other", MAIL_OPS))
    const all = [pendingSort("mail"), pendingSort("other"), pending()]
    const items = order.map((at) => prepare(all[at] ?? ""))
    await refused(items, request(items), {
      status: 409,
      reason: "ineligible",
      // The first that does not go with the ones before it.
      intentId: all[order[0] === 0 ? 2 : 0],
    })
    expect(actions()).toContain("approval.batch_refused.ineligible")
    const sorts = items.filter(({ intentId }) => intentId !== all[2])
    await post(handler(ok), request(sorts))
    expect(states(sorts)).toEqual(["approved", "approved"])
  })

  it("refuses a batch holding a confirm.field", async () => {
    const field = prepare(pending("confirm.field"))
    const items = [prepare(pending()), field]
    await refused(items, request(items), {
      status: 409,
      reason: "ineligible",
      intentId: field.intentId,
    })
  })

  it("refuses a batch holding an item prepared again since it was signed", async () => {
    const items = three()
    const body = request(items)
    prepare(items[1]!.intentId)
    await refused(items, body, {
      status: 409,
      reason: "stale",
      intentId: items[1]?.intentId,
    })
  })

  it("refuses a batch holding an item already decided", async () => {
    const items = three()
    const body = request(items)
    await send(
      handler(ok),
      "POST",
      `/approvals/${items[2]!.intentId}/decision`,
      {
        intentId: items[2]!.intentId,
        decision: "rejected",
      }
    )
    await refused(items, body, {
      status: 409,
      reason: "not_pending",
      intentId: items[2]?.intentId,
    })
    expect(states(items)).toEqual(["pending", "pending", "rejected"])
  })

  it("refuses a batch naming an item twice", async () => {
    const items = three()
    const doubled = [items[0]!, items[0]!]
    await refused(items, request(doubled), {
      status: 409,
      reason: "duplicate",
      intentId: items[0]?.intentId,
    })
  })

  it("answers not_found for an item that does not exist", async () => {
    const items = three()
    const ghost = { ...items[0]!, intentId: "no-such-intent" }
    const reply = await post(handler(ok), request([items[1]!, ghost]))
    expect(reply.status).toBe(404)
    expect(states(items)).toEqual(["pending", "pending", "pending"])
  })

  it("rejects only the item whose stored payload no longer matches its hash", async () => {
    const items = three()
    s.db
      .prepare("UPDATE intents SET payload_hash=? WHERE id=?")
      .run("0".repeat(64), items[1]!.intentId)
    const execute = vi.fn(ok)
    const reply = await post(handler(execute), request(items))
    expect(reply.body).toMatchObject({
      reason: "changed",
      intentId: items[1]?.intentId,
    })
    expect(execute).not.toHaveBeenCalled()
    expect(states(items)).toEqual(["pending", "rejected", "pending"])
    expect(actions()).toContain("alert.approval_mismatch")
  })

  it.each([
    ["reordered", (i: Item[]) => [i[1]!, i[0]!, i[2]!]],
    ["with one dropped", (i: Item[]) => i.slice(0, 2)],
    ["with one swapped for another", (i: Item[]) => [i[0]!, i[1]!, i[3]!]],
  ])("refuses a signed batch %s", async (_name, change) => {
    const all = [...three(), prepare(pending())]
    const signedOver = all.slice(0, 3)
    await refused(all, request(change(all), signedOver), {
      status: 403,
      reason: "signature",
    })
    expect(actions()).toContain("alert.approval_mismatch")
  })

  it("refuses a single-approval assertion", async () => {
    const items = three()
    const [first] = items
    const single = createHash("sha256")
      .update(
        JSON.stringify([first!.payloadHash, first!.intentId, first!.nonce])
      )
      .digest("base64url")
    await refused(
      items,
      { ...request(items), assertion: assertion(auth, single) },
      { status: 403, reason: "signature" }
    )
  })

  it("is refused on the single route, which approves nothing", async () => {
    const items = three()
    const [first] = items
    const reply = await send(
      handler(ok),
      "POST",
      `/approvals/${first!.intentId}/decision`,
      {
        intentId: first!.intentId,
        decision: "approved",
        nonce: first!.nonce,
        assertion: request(items).assertion,
      }
    )
    expect(reply.status).toBe(403)
    expect(approvalRows().filter((r) => r["decision"] === "approved")).toEqual(
      []
    )
    expect(states(items).slice(1)).toEqual(["pending", "pending"])
  })

  it("refuses a replay", async () => {
    const items = three()
    const body = request(items)
    expect((await post(handler(ok), body)).status).toBe(200)
    await refused(items, body, {
      status: 409,
      reason: "not_pending",
      intentId: items[0]?.intentId,
    })
  })

  it("marks every nonce of the batch used", async () => {
    const items = three()
    await post(handler(ok), request(items))
    const used = s.db
      .prepare(
        "SELECT count(*) AS n FROM approval_nonces WHERE used_at IS NOT NULL"
      )
      .get()
    expect(used?.["n"]).toBe(3)
  })

  it("approves nothing when the commit fails part way", async () => {
    const items = three()
    s.db.exec(
      `CREATE TRIGGER stop_second BEFORE INSERT ON approvals
       WHEN NEW.intent_id = '${items[1]!.intentId}'
       BEGIN SELECT RAISE(ABORT, 'stopped'); END`
    )
    const execute = vi.fn(ok)
    await expect(post(handler(execute), request(items))).rejects.toThrow(
      "stopped"
    )
    expect(execute).not.toHaveBeenCalled()
    expect(states(items)).toEqual(["pending", "pending", "pending"])
    expect(approvalRows()).toEqual([])
    expect(
      s.db.prepare("SELECT sign_count FROM credentials").get()?.["sign_count"]
    ).toBe(0)
  })

  it("goes on past a failed or throwing write, and sends one alert for them all", async () => {
    const items = three()
    const notify = vi.fn(() => Promise.resolve())
    state.push = {
      notifyExecution: notify,
    } as unknown as PhoneState["push"]
    const reply = await post(
      handler((id) => {
        if (id === items[0]!.intentId)
          return Promise.resolve({ ok: false, code: "session_unavailable" })
        if (id === items[1]!.intentId) return Promise.reject(new Error("boom"))
        return ok(id)
      }),
      request(items)
    )
    expect(reply.body).toMatchObject({
      items: [
        { execution: "refused" },
        { execution: "unknown" },
        { execution: "executed" },
      ],
    })
    // The one that most needs the owner: it may have been sent.
    expect(notify.mock.calls).toEqual([["unknown"]])
  })

  it("replies before slow writes finish, and nothing else can run them meanwhile", async () => {
    const items = three()
    const release: (() => void)[] = []
    const ran: string[] = []
    const execute: Execute = (id) => {
      ran.push(id)
      return new Promise((resolve) => {
        release.push(() => resolve({ ok: true } as unknown as ExecutionResult))
      })
    }
    const to = handler(execute, 5)
    const reply = await post(to, request(items))
    expect(reply.body).toMatchObject({
      items: items.map(() => ({ execution: "running" })),
    })
    // The third item is only waiting its turn: a retry must not jump the queue.
    const retry = await send(
      to,
      "POST",
      `/executions/${items[2]!.intentId}/retry`,
      {}
    )
    expect(retry.status).toBe(409)
    const listed = await send(to, "GET", "/executions/not-run")
    expect(listed.body).toEqual({ items: [] })
    // One at a time: each starts only when the one before it has answered.
    for (const started of [1, 2, 3]) {
      await vi.waitFor(() => expect(release).toHaveLength(started))
      expect(ran).toEqual(items.slice(0, started).map((i) => i.intentId))
      release[started - 1]?.()
    }
  })

  it("lists an approved write the gate never started, and a retry runs it", async () => {
    const items = three()
    // A gate that stopped after the commit: the rows exist and no write was attempted.
    await post(handler(), request(items))
    const listed = await send(handler(ok), "GET", "/executions/not-run")
    const parsed = validateGateNotRunList(listed.body)
    if (!parsed.ok) throw new Error("not-run list does not match its schema")
    expect(
      parsed.value.items.map((i) => [i.id, i.outcome, i.code]).sort()
    ).toEqual(items.map((i) => [i.intentId, "refused", "not_started"]).sort())
    const retry = await send(
      handler(ok),
      "POST",
      `/executions/${items[0]!.intentId}/retry`,
      {}
    )
    expect(retry.body).toEqual({
      id: items[0]!.intentId,
      execution: "executed",
    })
  })

  it("sends no alert for a batch that ran", async () => {
    const notify = vi.fn(() => Promise.resolve())
    state.push = {
      notifyExecution: notify,
    } as unknown as PhoneState["push"]
    await post(handler(ok), request(three()))
    expect(notify).not.toHaveBeenCalled()
  })

  it("lists a claimed write with no recorded result as unknown", async () => {
    const items = three()
    await post(handler(), request(items))
    s.db
      .prepare(
        "INSERT INTO execution_attempts(intent_id,direction,started_at) VALUES (?,'execute','then')"
      )
      .run(items[0]!.intentId)
    const listed = await send(handler(ok), "GET", "/executions/not-run")
    expect(listed.body).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          id: items[0]!.intentId,
          outcome: "unknown",
          code: "outcome_unresolved",
        }),
      ]) as unknown,
    })
  })
})

describe("GET /approvals", () => {
  it("marks only the items a batch would take", async () => {
    const eligible = pending()
    pending("email.send")
    pending("things.cancel_todo", { injection: { reasons: ["fence-tag"] } })
    const reply = await send(handler(), "GET", "/approvals")
    const parsed = validateGatePendingIntentList(reply.body)
    if (!parsed.ok) throw new Error("list does not match its schema")
    expect(
      parsed.value.intents.filter((i) => i.batchEligible).map((i) => i.id)
    ).toEqual([eligible])
  })

  it("marks clearing an inbox only when another could go with it", async () => {
    const marked = async () => {
      const reply = await send(handler(), "GET", "/approvals")
      const parsed = validateGatePendingIntentList(reply.body)
      if (!parsed.ok) throw new Error("list does not match its schema")
      return parsed.value.intents
        .filter((i) => i.batchEligible)
        .map((i) => i.id)
    }
    signedPin(s.db, manifest("other", MAIL_OPS))
    const todo = pending()
    const first = pendingSort("mail")
    expect(await marked()).toEqual([todo])
    const second = pendingSort("other")
    expect(await marked()).toEqual([todo, first, second])
  })
})
