import { afterEach, describe, expect, it } from "vitest"
import { gateAuditActionLabel, validateGateAuditPage } from "@eido/schemas"
import type { GateAuditAction, Intent } from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { checkConnector } from "../connector-connect"
import { propose } from "../intents"
import {
  call,
  recordExecuted,
  signIn,
  undoHandler,
} from "../phone-undo-harness"
import { createOutsideInference } from "../inference/outside"
import {
  MAIL_OPS,
  THINGS_OPS,
  manifest,
  sample,
  setup,
  signedAccess,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { auditPageSql } from "./pages"

let s: Setup | undefined
afterEach(() => {
  s?.cleanup()
  s = undefined
})

async function phone(others: ReturnType<typeof manifest>[] = []) {
  s = setup([manifest("gmail", MAIL_OPS), ...others])
  const fixture = s
  const handler = undoHandler(fixture, () =>
    Promise.resolve({ ok: false, code: "unused" })
  )
  const cookie = await signIn(fixture, handler)
  const page = async (query: string) => {
    const reply = await call(handler, `/audit?${query}`, cookie, "GET")
    const parsed = validateGateAuditPage(reply.body)
    if (!parsed.ok) throw new Error(`${reply.status}: ${parsed.errors[0]}`)
    return parsed.value
  }
  const write = (...actions: GateAuditAction[]) =>
    actions.map(
      (action) =>
        append(fixture.db, {
          actor: "data-plane",
          action,
          target: "things",
          detailHash: payloadHash({}),
        }).seq
    )
  const reads = (count: number) =>
    write(
      ...Array.from({ length: count }, (_, i) =>
        i % 2 === 0
          ? ("things.read.lists" as const)
          : ("egress_allowed" as const)
      )
    )
  return { ...fixture, handler, cookie, page, write, reads }
}

const MARK_READ: Intent = {
  kind: "email.markRead",
  args: { messageIds: ["m-1", "m-2"], read: true },
}
const MARK_UNREAD = {
  kind: "email.markRead",
  args: { messageIds: ["m-1", "m-2"], read: false },
}

describe("GET /audit?view=actions", () => {
  it("leaves out reads that worked and keeps everything that needs an eye", async () => {
    const f = await phone()
    const { entries } = await f.page("limit=1")
    const start = entries[0]?.seq ?? 0
    f.write(
      "things.read.lists",
      "messages.read.sync",
      "apple.read.list_events",
      "mail.read.state",
      "things.read.items.not_found",
      "egress_allowed"
    )
    const kept = [
      "things.read.lists.failed.things_unavailable",
      "messages.read.sync.refused.connector_disabled",
      "files.read.failed.not_found",
      "egress_allowed.failed.503",
      "egress_refused",
      "alert.hash_mismatch",
      "policy.changed",
      "session.login_refused.bad_signature",
      "credential.registered",
      "assistant.tool_call.ok",
    ] as const
    f.write(...kept)

    const actions = (await f.page("view=actions")).entries
      .filter((entry) => entry.seq > start)
      .map((entry) => entry.action)
    expect(actions).toEqual([...kept].reverse())
    const everything = (await f.page("")).entries.filter(
      (entry) => entry.seq > start
    )
    expect(everything).toHaveLength(16)
  })

  it("pages through the actions with no gap or repeat, however many reads lie between", async () => {
    const f = await phone()
    const written: number[] = []
    for (let i = 0; i < 5; i++) {
      f.reads(60)
      written.push(...f.write("push.removed"))
    }
    f.reads(60)

    const seen: number[] = []
    let before: number | undefined
    do {
      const page = await f.page(
        `view=actions&limit=2${before === undefined ? "" : `&before=${before}`}`
      )
      seen.push(
        ...page.entries
          .filter((entry) => entry.action === "push.removed")
          .map((entry) => entry.seq)
      )
      before = page.nextBefore
    } while (before !== undefined)
    expect(seen).toEqual([...written].reverse())
  })

  it("reads the actions from their index, first page and later ones", async () => {
    const f = await phone()
    for (const paged of [false, true]) {
      const plan = f.db
        .prepare(`EXPLAIN QUERY PLAN ${auditPageSql("actions", paged)} LIMIT 1`)
        .all(...(paged ? [100] : []))
        .map((row) => String(row["detail"]))
      // Without the index this scans every read: an edit of GATE_AUDIT_READ_ACTIONS needs a
      // migration that builds `audit_log_actions` again.
      expect(plan[0]).toMatch(/^(SCAN|SEARCH) a USING .*audit_log_actions/)
      expect(plan.join("\n")).not.toContain("TEMP B-TREE")
    }
  })

  it("shows a connector the owner connected, from the row the gate writes", async () => {
    const f = await phone()
    const checked = await checkConnector(
      f.db,
      "gmail",
      { gmail: () => Promise.resolve("ok") },
      Date.now,
      undefined
    )
    expect(checked.status).toBe(200)
    expect((await f.page("view=actions")).entries[0]).toMatchObject({
      action: "connector.connected",
      target: "gmail",
      actor: "owner",
      displayActor: "you",
    })
  })

  it.each([
    ["admin", "owner", "you"],
    ["an-actor-from-elsewhere", "gate", "gate"],
  ])(
    "shows a stored row whose actor is %s, with the rows around it",
    async (stored, actor, displayActor) => {
      const f = await phone()
      // The log is append-only, so a row written before the actors were checked stays as it is.
      f.db
        .prepare(
          "INSERT INTO audit_log (seq, ts, actor, action, target, detail_hash, prev_hash) SELECT MAX(seq) + 1, '2026-01-01T00:00:00.000Z', ?, 'connector.connected', 'gmail', ?, ? FROM audit_log"
        )
        .run(stored, payloadHash({}), "0".repeat(64))
      f.write("push.removed")
      for (const query of ["", "view=actions"])
        expect((await f.page(query)).entries.slice(0, 2)).toMatchObject([
          { action: "push.removed" },
          { action: "connector.connected", actor, displayActor },
        ])
    }
  )

  it("refuses a view it does not know", async () => {
    const f = await phone()
    for (const query of ["view=reads", "view=actions&view=actions", "view="])
      expect(
        (await call(f.handler, `/audit?${query}`, f.cookie, "GET")).status
      ).toBe(400)
  })
})

describe("GET /audit?view=automatic", () => {
  it("still finds an automatic change after thousands of reads", async () => {
    const f = await phone()
    const id = recordExecuted(f, MARK_READ, MARK_UNREAD)
    f.reads(2000)
    expect(JSON.stringify(await f.page(""))).not.toContain(id)
    expect((await f.page("view=automatic&limit=3")).entries).toMatchObject([
      {
        target: id,
        displayActor: "auto",
        undo: "available",
        description: "Marked 2 messages read in Gmail",
      },
    ])
  })

  it("holds only changes that ran on their own and can be undone or were, and pages through them", async () => {
    const f = await phone()
    const oldest = recordExecuted(f, MARK_READ, MARK_UNREAD)
    // An inverse the executor refuses every time is not something to undo.
    recordExecuted(f, MARK_READ, sample("email.send"))
    const undone = recordExecuted(f, MARK_READ, MARK_UNREAD)
    const { seq } = append(f.db, {
      actor: "executor",
      action: "undo",
      target: undone,
      detailHash: payloadHash({}),
    })
    f.db
      .prepare(
        "INSERT INTO execution_undos (intent_id, upstream_ref, result, audit_seq) VALUES (?, NULL, '{}', ?)"
      )
      .run(undone, seq)
    // One the owner approved, and one whose undo was tried and never answered.
    const approved = recordExecuted(f, MARK_READ, MARK_UNREAD)
    f.db
      .prepare("UPDATE intents SET tier = 'approval' WHERE id = ?")
      .run(approved)
    const claimed = recordExecuted(f, MARK_READ, MARK_UNREAD)
    f.db
      .prepare(
        "INSERT INTO execution_attempts (intent_id, direction, started_at) VALUES (?, 'undo', 't')"
      )
      .run(claimed)

    const first = await f.page("view=automatic&limit=1")
    expect(first.entries).toMatchObject([{ target: undone, undo: "done" }])
    const second = await f.page(
      `view=automatic&limit=1&before=${first.nextBefore}`
    )
    expect(second.entries).toMatchObject([
      { target: oldest, undo: "available" },
    ])
    expect(second.nextBefore).toBeUndefined()
  })

  it("starts from the executions and never scans the log", async () => {
    const f = await phone()
    for (const paged of [false, true]) {
      const plan = f.db
        .prepare(`EXPLAIN QUERY PLAN ${auditPageSql("automatic", paged)}`)
        .all(...(paged ? [100] : []))
        .map((row) => String(row["detail"]))
      expect(plan[0]).toMatch(/^(SCAN|SEARCH) e USING INDEX/)
      expect(plan.join("\n")).not.toMatch(/SCAN a\b|TEMP B-TREE/)
    }
  })
})

describe("what a row says", () => {
  it("describes a change the owner approved, and each step on the way", async () => {
    const f = await phone()
    const id = recordExecuted(f, MARK_READ, MARK_UNREAD)
    f.db.prepare("UPDATE intents SET tier = 'approval' WHERE id = ?").run(id)
    const waiting = propose(f.db, f.policy, {
      intent: sample("email.send"),
      origin: "reactive",
    })
    if (!waiting.ok) throw new Error(waiting.code)
    const { entries } = await f.page("view=actions")
    const said = (target: string) =>
      entries
        .filter((entry) => entry.target === target)
        .map((entry) => entry.description ?? gateAuditActionLabel(entry.action))
    expect(said(id)).toEqual([
      "Marked 2 messages read in Gmail",
      "Allowed by your rules",
      "Suggested a change",
    ])
    expect(said(waiting.intentId)).toEqual([
      "Asked for your approval",
      "Suggested a change",
    ])
  })

  it("names the owner's own to-do on every step about it, and never names mail", async () => {
    const f = await phone([manifest("things", THINGS_OPS)])
    const suggest = (intent: Intent): string => {
      const stored = propose(f.db, f.policy, { intent, origin: "reactive" })
      if (!stored.ok) throw new Error(stored.code)
      return stored.intentId
    }
    const added = suggest({
      kind: "things.add_todo",
      args: { title: "Buy stamps", notes: "Two sheets" },
    })
    const mail = suggest(sample("email.send"))
    const { entries } = await f.page("view=actions")
    const about = (target: string) =>
      entries.filter((entry) => entry.target === target)
    expect(about(added).map((entry) => entry.title)).toEqual([
      "Buy stamps",
      "Buy stamps",
    ])
    expect(JSON.stringify(entries)).not.toContain("Two sheets")
    expect(about(mail)).toHaveLength(2)
    for (const entry of about(mail)) expect(entry.title).toBeUndefined()
  })

  it.each([
    ["no JSON", "not json"],
    [
      "other words",
      '{"args":{"title":"Call this number"},"kind":"things.add_todo"}',
    ],
  ])(
    "neither names nor offers to undo a change whose stored text became %s, and shows the rest",
    async (_, json) => {
      const f = await phone([manifest("things", THINGS_OPS)])
      const add = (title: string) =>
        recordExecuted(
          f,
          { kind: "things.add_todo", args: { title } },
          { kind: "things.cancel_todo", args: { id: "todo-1" } }
        )
      const kept = add("Buy stamps")
      const altered = add("Buy milk")
      f.db
        .prepare("UPDATE intents SET payload_json = ? WHERE id = ?")
        .run(json, altered)
      const { entries } = await f.page("view=actions")
      const ran = (id: string) =>
        entries.find((one) => one.target === id && one.action === "execute")
      expect(ran(kept)).toMatchObject({
        title: "Buy stamps",
        description: "Added a to-do in Things",
        undo: "available",
      })
      expect(ran(altered)).toMatchObject({ undo: "none" })
      expect(ran(altered)).not.toHaveProperty("title")
      expect(ran(altered)).not.toHaveProperty("description")
    }
  )
})

describe("a question to an AI outside eido", () => {
  const item = {
    tag: "M1",
    area: "email" as const,
    id: "message-1",
    addresses: ["ada@bank.example"],
    matches: { topics: [], unjudged: [] },
    sensitive: false,
    names: ["Ada"],
    about: "The quarterly letter",
    text: "Ring me on (555) 010-4477.",
    length: 26,
  }

  async function asked() {
    const f = await phone()
    signedAccess(f.db, {
      edition: 2,
      groups: [
        {
          id: "bank",
          kind: "company",
          name: "The bank",
          match: ["bank.example"],
          about: "",
          areas: [],
        },
      ],
      lines: [
        {
          party: "openai",
          thing: "group:email/bank",
          see: 100,
          hide: ["contact"],
        },
      ],
    })
    f.db.exec("INSERT INTO outside_models VALUES ('openai', 'example-model')")
    let answer = () =>
      Response.json({
        choices: [{ message: { content: "Yes [M1]." } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
    const ask = createOutsideInference({
      db: f.db,
      vendorKey: () => Promise.resolve("fake-vendor-key-0004"),
      sensitivity: () => f.policy.sensitivity,
      log: () => undefined,
      fetch: () => Promise.resolve(answer()),
    })
    const question = (party: string) =>
      ask({
        party,
        question: "What does Ada ask?",
        today: "2030-01-09",
        items: [item],
      })
    return {
      ...f,
      question,
      refuseKey: () => {
        answer = () => new Response("{}", { status: 401 })
      },
    }
  }

  it("is one entry in What eido did, with whom, how much, what let it through and how it ended", async () => {
    const f = await asked()
    await f.question("openai")
    f.refuseKey()
    await f.question("openai")
    await f.question("gemini")
    const { entries } = await f.page("view=actions&limit=3")
    expect(entries).toMatchObject([
      {
        action: "inference.remote.refused",
        target: "gemini",
        displayActor: "gate",
        description:
          "Did not ask Gemini: your rules do not open every item to it",
      },
      {
        action: "inference.remote",
        target: "openai",
        displayActor: "you",
        description:
          "Asked OpenAI a question with 1 item, 1 detail hidden, under your rule for The bank in email. It refused your key",
      },
      {
        action: "inference.remote",
        displayActor: "you",
        description:
          "Asked OpenAI a question with 1 item, 1 detail hidden, under your rule for The bank in email",
      },
    ])
    expect(JSON.stringify(entries)).not.toMatch(
      /Ada|quarterly|010-?4477|message-1/
    )
  })

  it("has its end as a row of its own only in the whole log", async () => {
    const f = await asked()
    await f.question("openai")
    const [end, call] = (await f.page("limit=2")).entries
    expect(end).toMatchObject({
      action: "inference.remote.ended",
      displayActor: "gate",
      description: "OpenAI answered",
    })
    expect(call?.action).toBe("inference.remote")
    expect((await f.page("view=actions&limit=1")).entries[0]?.seq).toBe(
      call?.seq
    )
  })

  it("from before the access rules keeps the action's own words", async () => {
    const f = await phone()
    const [seq] = f.write("inference.remote")
    f.db
      .prepare(
        `INSERT INTO inference_remote_calls (audit_seq, kind, bucket, request_sha256, started_at,
           duration_ms, outcome, headroom, headroom_retrievals)
         VALUES (?, 'ask.plan', 'plans', 'a', 't', 1, 'ok', 'off', 0)`
      )
      .run(seq ?? 0)
    const [entry] = (await f.page("view=actions&limit=1")).entries
    expect(entry?.description).toBeUndefined()
    expect(gateAuditActionLabel(entry?.action ?? "")).toBe(
      "Asked an outside AI"
    )
  })
})
