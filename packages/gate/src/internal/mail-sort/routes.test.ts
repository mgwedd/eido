import { request as httpRequest } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ACCESS_DIAL,
  ACCESS_PARTIES,
  isModelParty,
  validateGateAuditPage,
  validateGateBatchDecisionResult,
  validateGateDecisionResult,
  validateGateMailSortIds,
  validateGateMailSortListSaved,
  validateGateMailSortSenders,
  validateGateMailSortStatus,
  validateGateNotRunList,
  validateGatePendingIntentList,
  validateGateUndoResult,
} from "@eido/schemas"
import type { GateMailSortList } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { accessSuggestions, TIGHTEN_AFTER } from "../access/suggestions"
import { resendApproved } from "../altered-approval"
import { issueNonce, reject } from "../approvals"
import { verifyChain } from "../audit"
import { stepRules } from "../decisions/step-rules"
import { createExecutor, writerLookup } from "../executor"
import { close, createGateServer, listen, MAX_BODY_BYTES } from "../http"
import type { GateRequest, Handler, Reply } from "../http"
import {
  editIntent,
  expireAllClosed,
  intentHistory,
  pendingIntents,
  propose,
} from "../intents"
import type { ProposeInput } from "../intents"
import { phoneHandler } from "../phone-routes"
import { kindTier } from "../policy"
import { dataPlaneHandler } from "../routes"
import { SESSION_COOKIE, startSession } from "../sessions"
import {
  WEBAUTHN,
  assertion,
  auditRows,
  deviceChallenge,
  loggedText,
  signedAccess,
  socketAddress,
  testAuthenticator,
} from "../test-fixtures"
import type { TestAuthenticator } from "../test-fixtures"
import { batchApprovalChallenge } from "../webauthn"
import { fakeMailbox, lost, never } from "./fake-mailbox.test-support"
import type { FakeMailbox } from "./fake-mailbox.test-support"
import { saveList } from "./lists"
import { MAX_LIST_BYTES } from "./routes"
import type { MailSorts } from "./run"
import {
  NEWS,
  RECEIPTS,
  approved,
  ids,
  intentState,
  listOf,
  messages,
  onlyLook,
  proposed,
  SENDER,
  settled,
  twoGroups,
  world,
} from "./sort-world.test-support"
import type { World } from "./sort-world.test-support"

const HOST = "gate.example.invalid"

let w: World
let other: FakeMailbox
let sorts: MailSorts
let auth: TestAuthenticator
let cookie: string
let phone: Handler
let data: Handler

/** A gate with its two listeners; `replyMs` is how long a reply waits. */
function serve(replyMs = 50): void {
  sorts = w.gate({ sorters: [w.box.sorter, other.sorter] })
  const executor = createExecutor(
    w.db,
    [],
    () => Promise.reject(new Error("no transport")),
    undefined,
    undefined,
    sorts
  )
  phone = phoneHandler({
    gate: () => ({
      db: w.db,
      policy: w.s.policy,
      webAuthn: WEBAUTHN,
      mailSorts: sorts,
    }),
    allowedHosts: [HOST],
    basePath: "",
    now: () => w.now.at,
    execute: (id) => executor.execute(id),
    undo: (id) => executor.undo(id),
    batchReplyMs: replyMs,
  })
  data = dataPlaneHandler(() => ({ db: w.db, policy: w.s.policy }))
}

beforeEach(() => {
  w = world(45, 10)
  w.now.at = new Date()
  other = fakeMailbox("other", 10, messages(20))
  auth = testAuthenticator()
  w.db
    .prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
    )
    .run(auth.credentialId, auth.publicKey, w.now.at.toISOString())
  cookie = `${SESSION_COOKIE}=${startSession(w.db, auth.credentialId, w.now.at).token}`
  serve()
})

afterEach(async () => {
  await sorts.close()
  w.s.cleanup()
})

async function send(
  to: Handler,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  session: string | null = cookie
): Promise<Reply> {
  const [route = "", query = ""] = path.split("?")
  const text = body === undefined ? "{}" : JSON.stringify(body)
  const request: GateRequest = {
    method,
    path: route,
    query: new URLSearchParams(query),
    headers: {
      host: HOST,
      ...(session === null ? {} : { cookie: session }),
      ...(method === "POST" ? { contentType: "application/json" } : {}),
    },
    body: (limit = MAX_BODY_BYTES) =>
      Promise.resolve(text.length > limit ? { ok: false } : { ok: true, text }),
  }
  return to(request)
}

const status = async (id: string) => {
  const reply = await send(phone, "GET", `/mail/sort/${id}`)
  const checked = validateGateMailSortStatus(reply.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

/** Signs one batch as the owner's phone does and posts the decision. */
function decide(id: string): Promise<Reply> {
  const prepared = issueNonce(w.db, id)
  if (!prepared.ok) throw new Error(prepared.code)
  return send(phone, "POST", `/approvals/${id}/decision`, {
    decision: "approved",
    intentId: id,
    nonce: prepared.nonce,
    assertion: assertion(
      auth,
      deviceChallenge(prepared.payloadHash, id, prepared.nonce)
    ),
  })
}

/** The stored intent of a batch. */
const payload = (id: string) => {
  const row = w.db
    .prepare("SELECT payload_json FROM intents WHERE id = ?")
    .get(id)
  return JSON.parse(String(row?.["payload_json"])) as {
    kind: string
    connector: string
    args: {
      listSha256: string
      count: number
      groups: { name: string; count: number; change: unknown }[]
    }
  }
}

describe("POST /mail/sort/lists", () => {
  const post = (list: unknown) => send(data, "POST", "/mail/sort/lists", list)
  const list = () => listOf(w.box, twoGroups(45, 5))

  it("stores a list under its hash, and the same list once", async () => {
    const first = await post(list())
    expect(first.status).toBe(201)
    const saved = validateGateMailSortListSaved(first.body)
    expect(saved).toMatchObject({ ok: true, value: { count: 40 } })
    // The same list with its keys in another order is the same list.
    const { groups, uidValidity, connector } = list()
    expect((await post({ groups, uidValidity, connector })).body).toEqual(
      first.body
    )
    expect(
      w.db.prepare("SELECT COUNT(*) AS n FROM mail_sort_lists").get()
    ).toEqual({ n: 1 })
  })

  it.each<[string, number, string, (l: GateMailSortList) => unknown]>([
    [
      "a message on it twice",
      400,
      "names a message twice",
      (l) => ({ ...l, groups: [...l.groups, ...l.groups.slice(0, 1)] }),
    ],
    [
      "a sender that is not in lower case",
      400,
      "not in lower case",
      (l) => ({
        ...l,
        groups: [{ messages: [{ id: "m1", from: "Ann@example.com" }] }],
      }),
    ],
    ["no group", 400, "$.groups", (l) => ({ ...l, groups: [] })],
    [
      "a connector that cannot sort",
      409,
      "no connector",
      (l) => ({ ...l, connector: "calendar" }),
    ],
    [
      "more messages than a batch may hold",
      400,
      "more than 20000",
      (l) => ({
        ...l,
        groups: [0, 1].map((g) => ({
          messages: Array.from({ length: 10_001 }, (_, n) => ({
            id: `${String(g)}-${String(n)}`,
            from: "",
          })),
        })),
      }),
    ],
  ])("refuses %s", async (_name, code, message, change) => {
    const reply = await post(change(list()))
    expect(reply.status).toBe(code)
    expect(JSON.stringify(reply.body)).toContain(message)
    expect(
      w.db.prepare("SELECT COUNT(*) AS n FROM mail_sort_lists").get()
    ).toEqual({ n: 0 })
  })

  it("refuses a connector that is turned off, and is not on the phone listener", async () => {
    w.db.exec("UPDATE connectors SET enabled = 0 WHERE name = 'mail'")
    expect((await post(list())).status).toBe(409)
    expect((await send(phone, "POST", "/mail/sort/lists", list())).status).toBe(
      404
    )
  })

  it("keeps the newest few that no batch names, and every one that is named", () => {
    const save = (n: number) =>
      saveList(
        w.db,
        listOf(w.box, [{ name: "A", ids: ids(0, n), change: NEWS }]),
        new Date(w.now.at.getTime() + n)
      ).listSha256
    // The oldest two are named: one waits for the owner, the other for its mailbox.
    const named = [
      approved(w, [{ name: "A", ids: ids(30, 40), change: NEWS }]),
      proposed(w, [{ name: "A", ids: ids(20, 40), change: NEWS }]),
    ].map((id) => payload(id).args.listSha256)
    const saved = Array.from({ length: 12 }, (_, n) => save(n + 1))
    // Saved again, so it is the newest.
    const again = save(20)
    const kept = w.db
      .prepare("SELECT sha256 FROM mail_sort_lists")
      .all()
      .map((row) => String(row["sha256"]))
    expect(kept.sort()).toEqual([...named, ...saved.slice(-7), again].sort())
  })

  it("notes each one in the log by its hash and its count", async () => {
    await post(list())
    expect(
      auditRows(w.db).filter((row) => row.action === "mail.sort.list_saved")
    ).toMatchObject([{ actor: "data-plane", target: "mail" }])
    expect(loggedText(w.db)).not.toMatch(/example\.com|"m\d+"/)
  })

  it("takes 20,000 messages over the socket, while other routes keep 1 MiB", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eido-sort-"))
    const socketPath = socketAddress(dir, "gate.sock")
    const server = createGateServer("data-plane", data, () => undefined)
    await listen(server, socketPath, 0o600)
    const over = (path: string, text: string) =>
      new Promise<number>((resolve, reject) => {
        const request = httpRequest(
          { socketPath, path, method: "POST" },
          (response) => {
            response.resume()
            response.on("end", () => resolve(response.statusCode ?? 0))
          }
        )
        request.on("error", reject)
        request.end(text)
      })
    try {
      const large = JSON.stringify({
        connector: "mail",
        uidValidity: "118000000",
        groups: [
          {
            messages: Array.from({ length: 20_000 }, (_, n) => ({
              id: `${"x".repeat(80)}${String(n)}==`,
              from: `someone.with.a.long.name${String(n)}@mail.example.com`,
              uid: n + 1,
            })),
          },
        ],
      })
      expect(large.length).toBeGreaterThan(3 * MAX_BODY_BYTES)
      expect(await over("/mail/sort/lists", large)).toBe(201)
      expect(await over("/intents", large)).toBe(413)
      expect(
        await over("/mail/sort/lists", " ".repeat(MAX_LIST_BYTES + 1))
      ).toBe(413)
      expect(await over("/mail/sort/lists", "{")).toBe(400)
    } finally {
      await close(server)
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe("proposing a batch", () => {
  const again = (input: Partial<ProposeInput>) =>
    propose(w.db, w.s.policy, {
      intent: payload(proposed(w, twoGroups(45, 5))),
      origin: "reactive",
      ...input,
    })

  it("waits for the owner, with every rule that could let it run opened as far as it goes", () => {
    const id = proposed(w, twoGroups(45, 5))
    expect(intentState(w, id)).toBe("pending")
    signedAccess(w.db, {
      dial: ACCESS_DIAL.length - 1,
      groups: [SENDER],
      // A model can only read.
      lines: ACCESS_PARTIES.filter(({ id }) => !isModelParty(id)).flatMap(
        ({ id: party }) =>
          ["area:email", "group:sender3", "group:email/sender3"].map(
            (thing) => ({
              party,
              thing,
              act: 2,
            })
          )
      ),
    })
    // What eido may do with other mail at this setting, so the rules above say something.
    expect(kindTier(w.db, w.s.policy, "email.archive", "mail")).toEqual({
      tier: "auto",
    })
    expect(kindTier(w.db, w.s.policy, "email.sort", "mail")).toEqual({
      tier: "approval",
    })
    const result = propose(w.db, w.s.policy, {
      intent: payload(id),
      origin: "reactive",
    })
    expect(result).toMatchObject({ ok: true, state: "pending" })
  })

  it.each([
    ["email", "area:email"],
    ["mail of someone on its list", "group:sender3"],
  ])(
    "is refused when eido may only look at %s, and one that waits is let go",
    (_name, thing) => {
      const id = proposed(w, twoGroups(45, 5))
      const intent = payload(id)
      onlyLook(w, thing)
      expect(expireAllClosed(w.db)).toBe(1)
      expect(intentState(w, id)).toBe("rejected")
      expect(
        propose(w.db, w.s.policy, { intent, origin: "reactive" })
      ).toMatchObject({ ok: false, code: "forbidden", errors: ["closed"] })
    }
  )

  it("turned down again and again, says nothing about what eido may do", () => {
    for (let time = 0; time < TIGHTEN_AFTER; time++)
      reject(w.db, proposed(w, twoGroups(45, 5)))
    expect(accessSuggestions(w.db, stepRules(w.db), Date.now())).toEqual([])
  })

  it("takes no tap in place of the passkey, alone or with others", async () => {
    const id = proposed(w, twoGroups(45, 5))
    const { payload_hash } =
      w.db.prepare("SELECT payload_hash FROM intents WHERE id = ?").get(id) ??
      {}
    const one = await send(phone, "POST", `/intents/${id}/tap`, {
      payloadHash: payload_hash,
    })
    expect(one.status).toBe(403)
    expect(
      (
        await send(phone, "POST", "/intents/tap", {
          items: [{ intentId: id, payloadHash: payload_hash }],
        })
      ).body
    ).toMatchObject({ code: "batch_refused", reason: "ineligible" })
    const unsigned = await send(phone, "POST", `/approvals/${id}/decision`, {
      decision: "approved",
      intentId: id,
      payloadHash: payload_hash,
    })
    expect(unsigned.status).toBe(403)
    expect(intentState(w, id)).toBe("pending")
    expect(w.box.calls.apply).toEqual([])
  })

  it.each<[string, Partial<ProposeInput>]>([
    ["a remote assistant", { party: "claude" }],
    ["a party nobody knows yet", { party: "someone-else" }],
    ["nobody", { origin: "proactive" }],
    ["a task", { origin: "task" }],
    ["a model, from a context pack", { contextPackId: "pack-1" }],
    ["flagged material", { injection: { reasons: ["fence-tag"] } }],
  ])("is refused when %s asks for it", (_name, input) => {
    expect(again(input)).toEqual({
      ok: false,
      code: "invalid_payload",
      errors: ["$.kind: only the owner can ask for this"],
    })
  })

  it.each<[string, string, (p: ReturnType<typeof payload>) => unknown]>([
    [
      "names a list the gate does not have",
      "$.args.listSha256: no such list",
      (p) => ({ ...p, args: { ...p.args, listSha256: "0".repeat(64) } }),
    ],
    [
      "is for another mailbox than its list",
      "$.connector: the list is of another connector",
      (p) => ({ ...p, connector: "other" }),
    ],
    [
      "leaves a group out",
      "$.args.groups: not the groups of the list",
      (p) => ({ ...p, args: { ...p.args, groups: p.args.groups.slice(1) } }),
    ],
    [
      "says a smaller number for a group",
      "$.args.groups: not the groups of the list",
      (p) => ({
        ...p,
        args: {
          ...p.args,
          groups: p.args.groups.map((g) => ({ ...g, count: 1 })),
        },
      }),
    ],
    [
      "says a smaller total",
      "$.args.count: not the number of messages on the list",
      (p) => ({ ...p, args: { ...p.args, count: 2 } }),
    ],
    [
      "moves mail to a folder called Trash",
      "$.args.groups[1].change.folder: is a name the mail service keeps for itself",
      (p) => ({
        ...p,
        args: {
          ...p.args,
          groups: p.args.groups.map((g, index) =>
            index === 1
              ? { ...g, change: { to: "folder", folder: "Trash", read: true } }
              : g
          ),
        },
      }),
    ],
  ])("is refused when it %s", (_name, error, change) => {
    const intent = change(payload(proposed(w, twoGroups(45, 5))))
    expect(propose(w.db, w.s.policy, { intent, origin: "reactive" })).toEqual({
      ok: false,
      code: "invalid_payload",
      errors: [error],
    })
  })

  it.each([
    ["Ne\u3164ws", "has a character that cannot be seen"],
    ["\u202eswen", "has a character that cannot be seen"],
    ["   ", "has space around it"],
    ["News ", "has space around it"],
    // The other group is called Receipts.
    ["RECEIPTS", "is the name of two groups"],
    ["Rec\uff45ipts", "is the name of two groups"],
  ])("is refused with a group called %j", (name, problem) => {
    const intent = payload(proposed(w, twoGroups(45, 5)))
    const [first, second] = intent.args.groups
    const groups = [first, { ...second, name }]
    expect(
      propose(w.db, w.s.policy, {
        intent: { ...intent, args: { ...intent.args, groups } },
        origin: "reactive",
      })
    ).toEqual({
      ok: false,
      code: "invalid_payload",
      errors: [`$.args.groups[1].name: ${problem}`],
    })
  })

  it("is refused with two names that only a no-break space tells apart", () => {
    expect(() =>
      proposed(w, [
        { name: "My mail", ids: ids(0, 5), change: RECEIPTS },
        { name: "My\u00a0mail", ids: ids(5, 9), change: NEWS },
      ])
    ).toThrow("$.args.groups[1].name: is the name of two groups")
  })

  it("lets the older one for the same mailbox go, and no other", async () => {
    const elsewhere = proposed(
      w,
      [{ name: "C", ids: ids(0, 20), change: RECEIPTS }],
      other
    )
    const signed = approved(w, [{ name: "A", ids: ids(0, 5), change: NEWS }])
    const older = proposed(w, twoGroups(45, 5))
    const opened = issueNonce(w.db, older)
    if (!opened.ok) throw new Error(opened.code)
    const newer = proposed(w, twoGroups(45, 6))
    expect(
      [elsewhere, signed, older, newer].map((id) => intentState(w, id))
    ).toEqual(["pending", "approved", "rejected", "pending"])
    expect(intentHistory(w.db, older)?.at(-1)).toMatchObject({
      to: "rejected",
      actor: "system",
      reason: "sort_replaced",
    })
    expect(verifyChain(w.db).ok).toBe(true)
    // Its card may still be open; signing it does nothing any more.
    const late = await send(phone, "POST", `/approvals/${older}/decision`, {
      decision: "approved",
      intentId: older,
      nonce: opened.nonce,
      assertion: assertion(
        auth,
        deviceChallenge(opened.payloadHash, older, opened.nonce)
      ),
    })
    expect(late.status).toBe(409)
    expect(w.box.calls.apply).toEqual([])
  })

  it("says in the owner's list which mailbox each is for, and in no other list", async () => {
    const mine = proposed(w, twoGroups(10))
    const theirs = proposed(
      w,
      [{ name: "A", ids: ids(0, 5), change: NEWS }],
      other
    )
    const list = validateGatePendingIntentList(
      (await send(phone, "GET", "/approvals")).body
    )
    if (!list.ok) throw new Error(list.errors.join("; "))
    expect(
      Object.fromEntries(
        list.value.intents.map(({ id, connector }) => [id, connector])
      )
    ).toEqual({ [mine]: "mail", [theirs]: "other" })
    expect(JSON.stringify(list.value)).not.toContain("example.com")
    expect(
      pendingIntents(w.db).filter((summary) => "connector" in summary)
    ).toEqual([])
  })

  it("keeps one waiting list for a mailbox however often it is asked", () => {
    for (let n = 5; n < 25; n++)
      proposed(w, [{ name: "A", ids: ids(0, n), change: NEWS }])
    expect(
      w.db
        .prepare("SELECT COUNT(*) AS n FROM intents WHERE state = 'pending'")
        .get()
    ).toEqual({ n: 1 })
    // The waiting one and the newest few that nothing names.
    expect(
      Number(
        w.db.prepare("SELECT COUNT(*) AS n FROM mail_sort_lists").get()?.["n"]
      )
    ).toBeLessThanOrEqual(9)
  })

  it("asked for again while it waits is the same one, and the owner is told once", async () => {
    const first = proposed(w, twoGroups(45, 5))
    let told = 0
    const gate = {
      db: w.db,
      policy: w.s.policy,
      notifyPending: () => {
        told++
      },
    }
    const ask = (id: string) =>
      send(
        dataPlaneHandler(() => gate),
        "POST",
        "/intents",
        { intent: payload(id), origin: "reactive" },
        null
      )
    expect(await ask(first)).toEqual({
      status: 201,
      body: { id: first, tier: "approval", state: "pending" },
    })
    expect(told).toBe(0)
    expect(intentState(w, first)).toBe("pending")
    // Turned down, it is a new one, and the owner hears of it.
    reject(w.db, first)
    expect((await ask(first)).body).not.toMatchObject({ id: first })
    expect(told).toBe(1)
  })

  it("cannot be edited, and stays as it was", () => {
    const id = proposed(w, twoGroups(45, 5))
    expect(
      editIntent(w.db, w.s.policy, id, payload(id), "approver")
    ).toMatchObject({ ok: false, code: "forbidden", errors: ["not_editable"] })
    expect(intentState(w, id)).toBe("pending")
  })

  it("is forbidden in a gate with no sorter for the mailbox", () => {
    const policy = {
      ...w.s.policy,
      hasWriter: writerLookup([], [other.sorter]),
    }
    expect(kindTier(w.db, policy, "email.sort", "other")).toEqual({
      tier: "approval",
    })
    expect(kindTier(w.db, policy, "email.sort", "mail")).toEqual({
      tier: "forbidden",
      reason: "no_writer",
    })
  })
})

describe("deciding", () => {
  it("runs a small batch before the reply", async () => {
    serve(30_000)
    const id = proposed(w, twoGroups(45, 5))
    const reply = await decide(id)
    expect(validateGateDecisionResult(reply.body)).toEqual({
      ok: true,
      value: {
        intentId: id,
        state: "approved",
        nudge: false,
        execution: "executed",
      },
    })
    expect(await status(id)).toMatchObject({ state: "done", done: 40 })
  })

  it("answers while a long one still runs, which then finishes", async () => {
    let go: (() => void) | undefined
    w.box.at = (step) =>
      step === "journalled" && go === undefined
        ? new Promise<void>((done) => (go = done))
        : undefined
    const id = proposed(w, twoGroups(45, 5))
    const reply = await decide(id)
    expect(validateGateDecisionResult(reply.body)).toMatchObject({
      ok: true,
      value: { execution: "running" },
    })
    expect(await status(id)).toMatchObject({ state: "running", done: 0 })
    // Nobody is asked about it, and it cannot be started a second time.
    const notRun = async () =>
      (await send(phone, "GET", "/executions/not-run")).body
    expect(await notRun()).toEqual({ items: [] })
    expect((await send(phone, "POST", `/executions/${id}/retry`)).status).toBe(
      409
    )
    expect(
      (
        await send(phone, "POST", `/executions/${id}/resolve`, {
          happened: false,
        })
      ).status
    ).toBe(409)
    go?.()
    await settled()
    expect(await status(id)).toMatchObject({ state: "done", done: 40 })
  })

  it("approves two mailboxes with one passkey, and one that is away does not hold up the other", async () => {
    let back: (() => void) | undefined
    w.box.at = (step) =>
      step === "prepare"
        ? new Promise<void>((resolve) => (back = resolve))
        : undefined
    const first = proposed(w, twoGroups(45, 5))
    const second = proposed(
      w,
      [{ name: "C", ids: ids(0, 20), change: RECEIPTS }],
      other
    )
    const items = [first, second].map((id) => {
      const prepared = issueNonce(w.db, id)
      if (!prepared.ok) throw new Error(prepared.code)
      return prepared
    })
    const reply = await send(phone, "POST", "/approvals/batch/decision", {
      items: items.map(({ intentId, nonce }) => ({ intentId, nonce })),
      assertion: assertion(
        auth,
        batchApprovalChallenge(items).toString("base64url")
      ),
    })
    expect(validateGateBatchDecisionResult(reply.body)).toMatchObject({
      ok: true,
      value: {
        items: [
          { intentId: first, execution: "running" },
          { intentId: second, execution: "executed" },
        ],
      },
    })
    back?.()
  })

  it("lists a refused batch, and runs it on a retry", async () => {
    w.db.exec("UPDATE connectors SET health = 'open' WHERE name = 'mail'")
    const id = proposed(w, twoGroups(45, 5))
    expect((await decide(id)).body).toMatchObject({ execution: "refused" })
    const list = validateGateNotRunList(
      (await send(phone, "GET", "/executions/not-run")).body
    )
    expect(list).toMatchObject({
      ok: true,
      value: {
        items: [{ id, kind: "email.sort", code: "connector_unavailable" }],
      },
    })
    expect(await status(id)).toMatchObject({ state: "waiting", done: 0 })
    w.db.exec("UPDATE connectors SET health = 'healthy' WHERE name = 'mail'")
    expect((await send(phone, "POST", `/executions/${id}/retry`)).body).toEqual(
      { id, execution: "executed" }
    )
  })

  it("does not list or offer a batch that an earlier gate left paused", async () => {
    const id = approved(w, twoGroups(45, 5))
    w.box.at = (step) => (step === "journalled" ? never() : undefined)
    void w.gate().execute(id)
    await settled()
    serve()
    expect((await send(phone, "GET", "/executions/not-run")).body).toEqual({
      items: [],
    })
    expect((await send(phone, "POST", `/executions/${id}/retry`)).status).toBe(
      409
    )
    w.box.at = () => undefined
  })
})

describe("the owner's routes", () => {
  it("need the session and a batch", async () => {
    const id = approved(w, twoGroups(45, 5))
    expect((await send(phone, "GET", "/mail/sort", {}, null)).status).toBe(401)
    expect((await send(data, "GET", "/mail/sort", {})).status).toBe(404)
    for (const [method, path] of [
      ["GET", `/mail/sort/${id}`],
      ["GET", `/mail/sort/${id}/senders?group=0`],
      ["POST", `/mail/sort/${id}/stop`],
      ["POST", `/mail/sort/${id}/undo`],
    ] as const) {
      expect((await send(phone, method, path, {}, null)).status).toBe(401)
      expect((await send(data, method, path, {})).status).toBe(404)
      expect(
        (await send(phone, method, path.replace(id, "nothing"), {})).status
      ).toBe(404)
    }
  })

  it("answer 503 in a gate that sorts no mail", async () => {
    const bare = phoneHandler({
      gate: () => ({ db: w.db, policy: w.s.policy, webAuthn: WEBAUTHN }),
      allowedHosts: [HOST],
      basePath: "",
      now: () => w.now.at,
      execute: (id) =>
        createExecutor(w.db, [], () =>
          Promise.reject(new Error("none"))
        ).execute(id),
    })
    const id = approved(w, twoGroups(45, 5))
    for (const [method, path] of [
      ["GET", ""],
      ["GET", "/senders?group=0"],
      ["POST", "/stop"],
      ["POST", "/undo"],
    ] as const)
      expect(
        (await send(bare, method, `/mail/sort/${id}${path}`, {})).status
      ).toBe(503)
    expect((await send(bare, "GET", "/mail/sort")).status).toBe(503)
    expect(
      (await send(bare, "POST", `/executions/${id}/retry`)).body
    ).toMatchObject({ execution: "refused" })
  })

  describe("list the batches there are", () => {
    const listed = async () => {
      const reply = await send(phone, "GET", "/mail/sort")
      const checked = validateGateMailSortIds(reply.body)
      if (!checked.ok) throw new Error(checked.errors.join("; "))
      return checked.value.intentIds
    }
    const one = (n: number) => [
      { name: "A", ids: [`m${String(n)}`], change: RECEIPTS },
    ]

    it("those that wait or are under way first, then what ended, newest first", async () => {
      const first = approved(w, one(1))
      await sorts.execute(first)
      w.now.at = new Date(w.now.at.getTime() + 60_000)
      const second = approved(w, one(2))
      await sorts.execute(second)
      const undone = await send(phone, "POST", `/mail/sort/${first}/undo`, {})
      expect(undone.status).toBe(200)
      await settled()
      expect(await listed()).toEqual([second, first])

      const waiting = proposed(w, one(3))
      const elsewhere = approved(w, one(4), other)
      other.at = (step) => (step === "apply" ? never() : undefined)
      void sorts.execute(elsewhere)
      await settled()
      expect(await listed()).toEqual([elsewhere, waiting, second, first])
      other.at = () => undefined

      // A gate that starts anew says the same, and drops what can no longer be undone.
      w.now.at = new Date(w.now.at.getTime() + 31 * 24 * 60 * 60 * 1000)
      serve()
      sorts.resume()
      // The session has ended by then, so not over the route.
      expect(sorts.list()).toEqual([elsewhere, waiting])
    })

    it("and none that was turned down, failed, could not start or was changed", async () => {
      reject(w.db, proposed(w, one(1)))
      w.box.refuses = new Set(["m2"])
      const failed = approved(w, one(2))
      expect(await sorts.execute(failed)).toMatchObject({
        code: "mailbox_refused",
      })
      w.db.exec("UPDATE connectors SET health = 'open' WHERE name = 'mail'")
      expect(await sorts.execute(approved(w, one(3)))).toMatchObject({
        code: "connector_unavailable",
      })
      const altered = proposed(w, one(4))
      expect(await listed()).toEqual([altered])
      w.db
        .prepare(
          "UPDATE intents SET payload_json = replace(payload_json, 'Receipts', 'Else') WHERE id = ?"
        )
        .run(altered)
      expect(await listed()).toEqual([])
    })

    it("one put up again after it was altered, which core never proposed", async () => {
      const id = approved(w, one(1))
      w.db
        .prepare(
          "UPDATE intents SET payload_json = replace(payload_json, 'Receipts', 'Else') WHERE id = ?"
        )
        .run(id)
      expect(await sorts.execute(id)).toMatchObject({ code: "hash_mismatch" })
      const again = resendApproved(w.db, w.s.policy, id)
      if (!again.ok) throw new Error(again.code)
      expect(await listed()).toEqual([again.intentId])
    })
  })

  it("stop a run that waits for its mailbox", async () => {
    let applied = 0
    w.box.at = (step) => {
      if (step === "apply" && ++applied > 1) lost()
    }
    const id = approved(w, twoGroups(45, 5))
    const run = sorts.execute(id)
    await settled()
    expect(await status(id)).toMatchObject({ state: "paused", done: 10 })
    expect(
      (await send(phone, "POST", `/mail/sort/${id}/stop`, { now: true })).status
    ).toBe(400)
    const reply = await send(phone, "POST", `/mail/sort/${id}/stop`)
    expect(reply.status).toBe(200)
    await run
    expect(await status(id)).toMatchObject({
      state: "done",
      done: 10,
      skipped: [{ reason: "stopped", count: 30 }],
    })
    expect((await send(phone, "POST", `/mail/sort/${id}/stop`)).status).toBe(
      409
    )
  })

  it("undo one group, and refuse what cannot be undone", async () => {
    const id = approved(w, twoGroups(45, 5))
    const undo = (body: unknown) =>
      send(phone, "POST", `/mail/sort/${id}/undo`, body)
    expect((await undo({})).status).toBe(409)
    await sorts.execute(id)
    expect((await undo({ group: 40 })).status).toBe(400)
    expect((await undo({ group: 5 })).status).toBe(409)
    const reply = await undo({ group: 0 })
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ state: "undoing" })
    await settled()
    expect(await status(id)).toMatchObject({
      state: "done",
      groups: [{ undone: 20 }, { undone: 0 }],
    })
    w.db.exec("UPDATE connectors SET enabled = 0 WHERE name = 'mail'")
    expect((await undo({ group: 1 })).status).toBe(503)
  })

  it("say nothing about a batch whose record was changed", async () => {
    const id = approved(w, twoGroups(45, 5))
    w.db.exec("UPDATE intents SET payload_hash = 'x' WHERE kind = 'email.sort'")
    expect((await send(phone, "GET", `/mail/sort/${id}`)).status).toBe(409)
    expect(
      (await send(phone, "GET", `/mail/sort/${id}/senders?group=0`)).status
    ).toBe(409)
    expect((await send(phone, "POST", `/mail/sort/${id}/undo`)).status).toBe(
      409
    )
  })

  describe("name every sender of a group", () => {
    // 250 senders with a message each, the first two with three, behind another group.
    const many = () => {
      const all = Array.from({ length: 250 }, (_, n) => n).flatMap((n) =>
        Array.from({ length: n < 2 ? 3 : 1 }, (_, k) => {
          const id = `s${String(n)}-${String(k)}`
          w.box.messages.set(id, {
            from: `a${String(n).padStart(3, "0")}@example.com`,
            unread: true,
            starred: n < 3 && k === 0,
            labels: new Set(),
            place: "inbox",
          })
          return id
        })
      )
      return proposed(w, [
        { name: "News", ids: ids(0, 5), change: NEWS },
        { name: "Receipts", ids: all, change: RECEIPTS },
      ])
    }
    const page = async (id: string, query: string) => {
      const reply = await send(
        phone,
        "GET",
        `/mail/sort/${id}/senders?${query}`
      )
      if (reply.status !== 200) return reply.status
      const checked = validateGateMailSortSenders(reply.body)
      if (!checked.ok) throw new Error(checked.errors.join("; "))
      return checked.value
    }

    it("in pages of 100, those with the most messages first", async () => {
      const id = many()
      const seen: { address: string; count: number }[] = []
      const nexts: (number | null)[] = []
      for (let next: number | null = 0; next !== null;) {
        const found = await page(id, `group=1&offset=${String(next)}`)
        if (typeof found === "number") throw new Error(String(found))
        seen.push(...found.senders)
        next = found.next
        nexts.push(next)
      }
      expect(nexts).toEqual([100, 200, null])
      expect(seen).toEqual(
        Array.from({ length: 250 }, (_, n) => ({
          address: `a${String(n).padStart(3, "0")}@example.com`,
          count: n < 2 ? 3 : 1,
        }))
      )
      expect(await page(id, "group=0")).toEqual({
        senders: [0, 1, 2, 3, 4].map((n) => ({
          address: `sender${String(n)}@example.com`,
          count: 1,
        })),
        next: null,
      })
      const { groups } = await status(id)
      expect(groups.map((g) => [g.senders.length, g.senderCount])).toEqual([
        [5, 5],
        [50, 250],
      ])
      expect(groups[1]?.senders).toEqual(seen.slice(0, 50))
    })

    it("and how many of its messages were starred on the list", async () => {
      const id = many()
      const { groups } = await status(id)
      expect(groups.map((g) => g.starred)).toEqual([0, 3])
      // A star the owner takes off later changes nothing of what is signed.
      for (const message of w.box.messages.values()) message.starred = false
      expect((await status(id)).groups[1]?.starred).toBe(3)
    })

    it("and refuse a page that is not there", async () => {
      const id = many()
      for (const query of [
        "",
        "offset=0",
        "group=2",
        "group=-1",
        "group=1&offset=250",
        "group=0&offset=5",
        "group=1&offset=x",
        "group=1&group=0",
        "group=1&limit=5",
      ])
        expect(await page(id, query), query).toBe(400)
    })

    it("but not from a list that was changed", async () => {
      const id = proposed(w, [{ name: "A", ids: ids(3, 9), change: NEWS }])
      w.db.exec("UPDATE mail_sort_lists SET list_json = list_json || ' '")
      expect(await page(id, "group=0")).toBe(409)
    })
  })
})

describe("Activity", () => {
  const entry = async (id: string) => {
    const page = validateGateAuditPage(
      (await send(phone, "GET", "/audit?view=actions")).body
    )
    if (!page.ok) throw new Error(page.errors.join("; "))
    const rows = page.value.entries.filter(
      (row) => row.target === id && row.action === "execute"
    )
    expect(rows).toHaveLength(1)
    return rows[0]
  }

  it("shows one row with what was cleared, and Undo until it is used up", async () => {
    const id = approved(w, twoGroups(45, 5))
    w.box.messages.delete("m0")
    await sorts.execute(id)
    expect(await entry(id)).toMatchObject({
      description: "Cleared 39 emails",
      undo: "available",
      displayActor: "you",
    })
    const undo = (group: number) =>
      send(phone, "POST", `/mail/sort/${id}/undo`, { group })
    await undo(0)
    await settled()
    expect(await entry(id)).toMatchObject({ undo: "available" })
    await undo(1)
    await settled()
    expect(await entry(id)).toMatchObject({ undo: "done" })
  })

  it("offers Undo of a batch that moved nothing and left its label on", async () => {
    w.box.stays = new Set(ids(1, 4))
    const id = approved(w, [{ name: "A", ids: ids(1, 4), change: RECEIPTS }])
    await sorts.execute(id)
    expect(await entry(id)).toMatchObject({
      description: "Changed 3 emails, and moved none",
      undo: "available",
    })
    expect(
      await send(phone, "POST", "/executions/undo", { ids: [id] })
    ).toMatchObject({ body: { items: [{ id, outcome: "undone" }] } })
    expect(w.box.messages.get("m1")).toMatchObject({
      labels: new Set(),
      unread: true,
    })
    expect(await entry(id)).toMatchObject({ undo: "done" })
  })

  it("offers no Undo once 30 days have passed", async () => {
    const id = approved(w, twoGroups(45, 5))
    w.now.at = new Date(w.now.at.getTime() - 31 * 24 * 60 * 60 * 1000)
    await sorts.execute(id)
    w.now.at = new Date()
    expect(await entry(id)).toMatchObject({ undo: "none" })
  })

  it("undoes all of a batch from its row, saying when that is not finished yet", async () => {
    const id = approved(w, twoGroups(45, 5))
    await sorts.execute(id)
    let go: (() => void) | undefined
    w.box.at = (step) =>
      step === "undo" && go === undefined
        ? new Promise<void>((done) => (go = done))
        : undefined
    const press = () => send(phone, "POST", `/executions/${id}/undo`)
    const first = await press()
    expect(validateGateUndoResult(first.body)).toEqual({
      ok: true,
      value: { id, undone: false },
    })
    expect(await entry(id)).toMatchObject({ undo: "none" })
    go?.()
    expect((await press()).body).toEqual({ id, undone: true })
    expect((await press()).status).toBe(409)
    expect(await status(id)).toMatchObject({ state: "undone", undone: 40 })
    expect(auditRows(w.db).filter((r) => r.action === "undo")).toHaveLength(1)
    expect(loggedText(w.db)).not.toContain("example.com")
  })

  it("undoes two batches of one run side by side, so a slow mailbox holds up no other", async () => {
    const older = approved(
      w,
      [{ name: "B", ids: ids(0, 5), change: NEWS }],
      other
    )
    const newer = approved(w, twoGroups(45, 5))
    await sorts.execute(older)
    await sorts.execute(newer)
    const page = validateGateAuditPage(
      (await send(phone, "GET", "/audit?view=actions")).body
    )
    if (!page.ok) throw new Error(page.errors.join("; "))
    expect(page.value.runs).toMatchObject([
      {
        party: "eido",
        changes: 2,
        kinds: [{ kind: "email.sort", count: 2 }],
        undoIds: [newer, older],
      },
    ])
    w.box.at = never
    const reply = await send(phone, "POST", "/executions/undo", {
      ids: [newer, older],
    })
    expect(reply.body).toEqual({
      items: [
        { id: newer, outcome: "running" },
        { id: older, outcome: "undone" },
      ],
    })
  })
})

it("keeps the change of each group apart", async () => {
  const id = approved(w, [
    { name: "A", ids: ["m1", "m2"], change: NEWS },
    { name: "B", ids: ["m3"], change: RECEIPTS },
  ])
  await sorts.execute(id)
  expect(["m1", "m2", "m3"].map((m) => w.box.messages.get(m)?.place)).toEqual([
    "News",
    "News",
    "archive",
  ])
})
