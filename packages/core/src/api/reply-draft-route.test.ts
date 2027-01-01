import type { DatabaseSync } from "node:sqlite"
import {
  GateRequestError,
  GateUnavailableError,
  GateUnconfirmedError,
} from "@eido/gate"
import type { IntentClient } from "@eido/gate"
import type { GateIntentStatus } from "@eido/schemas"
import {
  validateCoreApiError,
  validateCoreApiReplyDraftResponse,
  validateGateIntentProposal,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
  GROUP_CHAT,
  MIRA,
  MIRA_CHAT,
  TOBIN,
  TOBIN_CHAT,
  chatWith,
  everyRow,
  namePeople,
  own,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { mail, sha } from "../context/context.test-support"
import { threadKeyOf, threadSubjectId } from "../digest/thread"
import { createModelClient } from "../inference/client"
import { createInferenceQueue } from "../inference/queue"
import { startStubModelServer } from "../inference/stub-server"
import type { StubModelServer } from "../inference/stub-server"
import { addDocs, ledgerFixture, testDoc } from "../ledger/ledger.test-support"
import { insertObligation } from "../ledger/store"
import { syncTextObligations } from "../obligations/texts"
import { writePreparation } from "../prepared/store"
import { createProposalLimiter } from "../propose/limiter"
import { fakeGate } from "../propose/propose.test-support"
import type { GateAnswer } from "../propose/propose.test-support"
import type { AskRole } from "../ask/types"
import type { ProfileStore } from "../profile/store"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"
import { createReplyDrafter } from "./reply-draft-route"
import type { ReplyDraftDeps } from "./reply-draft-route"

const DRAFT = {
  kind: "email.draft",
  args: {
    to: ["cleo.varn@example.invalid"],
    subject: "Re: Lease renewal",
    body: "Lorem ipsum dolor sit amet.",
    inReplyToMessageId: "m-2",
  },
}
/** A send the model must never get through: email.send takes no reply threading id. */
const SEND = {
  kind: "email.send",
  args: {
    to: DRAFT.args.to,
    subject: DRAFT.args.subject,
    body: DRAFT.args.body,
  },
}
const reply = (intents: unknown[]): string =>
  JSON.stringify({ result: "intents", intents })

let db: DatabaseSync
let profile: ProfileStore
let entityId: string
let server: StubModelServer | undefined

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  profile = fixture.profile
  entityId = fixture.property.id
})

afterEach(async () => {
  db.close()
  await server?.close()
  server = undefined
})

/** A two-message thread from Cleo, and an open reply owed on its newest message. */
async function owedThread(
  options: {
    thread?: string
    source?: string
    direction?: "owed" | "waiting"
    status?: "open" | "done"
  } = {}
): Promise<number> {
  const thread = options.thread ?? "t-1"
  const source = options.source ?? "gmail"
  const docs = ["m-1", "m-2"].map((id, i) => ({
    ...mail({
      id: `${thread === "t-1" ? "" : `${thread}-`}${id}`,
      date: `2030-02-0${String(i + 1)}T08:00:00.000Z`,
      subject: "Lease renewal",
      from: "Cleo Varn",
      body: "Lorem ipsum dolor sit amet, consectetur adipiscing elit.",
      threadId: thread,
    }),
    source,
    entityId,
  }))
  const [, anchor = ""] = addDocs(db, docs)
  return insertObligation(db, {
    entityId,
    action: "Reply to Cleo Varn",
    status: options.status ?? "open",
    docId: anchor,
    span: { start: 0, end: 5 },
    direction: options.direction ?? "owed",
    threadId: `key-${thread}`,
    anchorMessageId: `<${thread}-anchor@example.invalid>`,
  })
}

type Gate = ReturnType<typeof fakeGate> &
  Pick<IntentClient, "status"> & {
    states: Map<string, GateIntentStatus["state"] | GateRequestError>
    /** Intents whose discard (a separate email.trash) the gate reports executed. */
    discarded: Set<string>
    statusCalls: string[]
  }

/** The propose fake, plus a `status` that answers from `states` (default: the intent is approved). */
function gateWith(script: GateAnswer[] = []): Gate {
  const base = fakeGate(script)
  const states = new Map<string, GateIntentStatus["state"] | GateRequestError>()
  const discarded = new Set<string>()
  const statusCalls: string[] = []
  return {
    ...base,
    states,
    discarded,
    statusCalls,
    status: (id: string) => {
      statusCalls.push(id)
      const state = states.get(id) ?? "approved"
      if (state instanceof GateRequestError) return Promise.reject(state)
      const intent = base.proposals[Number(id.slice(4)) - 1]?.intent
      return Promise.resolve({
        id,
        kind:
          intent !== undefined && "kind" in intent
            ? String(intent.kind)
            : "email.draft",
        tier: "auto",
        state,
        edited_from: null,
        discarded: discarded.has(id),
      })
    },
  }
}

async function drafterDeps(
  replies: string[],
  gate: Pick<IntentClient, "propose" | "status">,
  maxProposalsPerHour = 100
): Promise<ReplyDraftDeps> {
  server = await startStubModelServer({
    contextTokens: 32768,
    replies: replies.map((text) => ({ deltas: [text] })),
  })
  const queue = createInferenceQueue(
    createModelClient({
      baseUrl: server.url,
      contextTokens: 32768,
      maxReplyTokens: 500,
    })
  )
  return {
    db,
    gate,
    queue: () => Promise.resolve(queue),
    limiter: createProposalLimiter({ maxProposalsPerHour }),
    budgetTokens: () => 2000,
    timezone: () => Promise.resolve("Etc/UTC"),
    charsPerToken: 3,
    now: () => new Date("2030-03-01T12:00:00.000Z"),
  }
}

function handlerFor(deps: ReplyDraftDeps, role?: AskRole): ApiHandler {
  return createApiHandler({
    profile,
    ...(role === undefined
      ? {}
      : {
          admit: () =>
            Promise.resolve({ role, ended: () => Promise.resolve(null) }),
        }),
    allowedHosts: ["core.test"],
    draftReply: createReplyDrafter(deps),
  })
}

function post(handle: ApiHandler, body: unknown): Promise<Response> {
  return handle(
    new Request("http://core.test/replies/draft", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  )
}

async function errorOf(response: Response): Promise<{
  code: string
  message: string
}> {
  const checked = validateCoreApiError(await response.json())
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value.error
}

function storedDrafts(): Record<string, unknown>[] {
  return db
    .prepare("SELECT thread_key, obligation_id, intent_id FROM reply_drafts")
    .all()
    .map((row) => ({ ...row }))
}

const lastPrompt = (): string =>
  server?.completions().at(-1)?.turns.at(-1)?.content ?? ""

describe("POST /replies/draft", () => {
  test("proposes one email.draft intent pinned to the thread's connector and returns its Activity link", async () => {
    const id = await owedThread()
    const gate = gateWith([{ id: "int_7", tier: "auto", state: "approved" }])
    const handle = handlerFor(await drafterDeps([reply([DRAFT])], gate))
    const response = await post(handle, { obligationId: id })
    expect(response.status).toBe(201)
    const body: unknown = await response.json()
    expect(validateCoreApiReplyDraftResponse(body).ok).toBe(true)
    expect(body).toEqual({
      intentId: "int_7",
      kind: "email.draft",
      tier: "auto",
      state: "approved",
      activityHref: "/?open=done&intent=int_7",
      created: true,
    })
    expect(gate.proposals.map((p) => p.intent)).toEqual([
      { ...DRAFT, connector: "gmail" },
    ])
    expect(gate.proposals[0]?.origin).toBe("reactive")
    expect(gate.proposals[0]?.sources?.documentIds).toContain(sha("m-2"))
    expect(lastPrompt()).toContain(
      "Intent kinds offered for this request: email.draft\n"
    )
    expect(storedDrafts()).toEqual([
      { thread_key: "key-t-1", obligation_id: id, intent_id: "int_7" },
    ])
  })

  test("a draft is written with the owner's wishes and nothing else they told", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const handle = handlerFor({
      ...(await drafterDeps([reply([DRAFT])], gate)),
      memory: {
        known: () => ({
          memories: [
            { id: "m1", text: "My sister Dana pays my rent" },
            { id: "m2", text: "I like short mails" },
          ],
        }),
      },
    })
    const response = await post(handle, { obligationId: id })
    expect(response.status).toBe(201)
    expect(lastPrompt()).toContain("I like short mails")
    expect(lastPrompt()).not.toContain("Dana")
    expect(gate.proposals.map((p) => p.intent)).toEqual([
      { ...DRAFT, connector: "gmail" },
    ])
  })

  test("a draft another role asks for is written without the owner's memories", async () => {
    const id = await owedThread()
    const deps = await drafterDeps([reply([DRAFT])], gateWith())
    const memory = {
      known: () => ({ memories: [{ id: "m1", text: "I like short mails" }] }),
    }
    const handle = handlerFor({ ...deps, memory }, "assistant")
    expect((await post(handle, { obligationId: id })).status).toBe(201)
    expect(lastPrompt()).toContain("Lease renewal")
    expect(lastPrompt()).not.toContain("short mails")
  })

  test("the Activity link escapes the intent id", async () => {
    const id = await owedThread()
    const gate = gateWith([{ id: "int/7&x", tier: "auto", state: "approved" }])
    const handle = handlerFor(await drafterDeps([reply([DRAFT])], gate))
    const body = (await (await post(handle, { obligationId: id })).json()) as {
      activityHref: string
    }
    expect(body.activityHref).toBe("/?open=done&intent=int%2F7%26x")
  })

  test("a Proton thread pins the Proton connector's manifest name", async () => {
    const id = await owedThread({ source: "proton" })
    const gate = gateWith()
    const handle = handlerFor(await drafterDeps([reply([DRAFT])], gate))
    expect((await post(handle, { obligationId: id })).status).toBe(201)
    expect(gate.proposals[0]?.intent).toMatchObject({
      connector: "proton-mail",
    })
  })

  test("the same thread again returns the live draft and proposes nothing", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const handle = handlerFor(await drafterDeps([reply([DRAFT])], gate))
    await post(handle, { obligationId: id })
    gate.states.set("int_1", "executed")
    const again = await post(handle, { obligationId: id })
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({
      intentId: "int_1",
      kind: "email.draft",
      tier: "auto",
      state: "executed",
      activityHref: "/?open=done&intent=int_1",
      created: false,
    })
    expect(gate.proposals).toHaveLength(1)
    expect(server?.completions()).toHaveLength(1)
  })

  test("two concurrent calls for one thread propose one intent and both return it", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const handle = handlerFor(
      await drafterDeps([reply([DRAFT]), reply([DRAFT])], gate)
    )
    const responses = await Promise.all([
      post(handle, { obligationId: id }),
      post(handle, { obligationId: id }),
    ])
    const bodies = (await Promise.all(responses.map((r) => r.json()))) as {
      intentId: string
      created: boolean
    }[]
    expect(gate.proposals).toHaveLength(1)
    expect(server?.completions()).toHaveLength(1)
    expect(responses.map((r) => r.status).sort()).toEqual([200, 201])
    expect(bodies.map((b) => b.intentId)).toEqual(["int_1", "int_1"])
    expect(storedDrafts()).toHaveLength(1)
  })

  test("calls for two different threads each get their own draft", async () => {
    const first = await owedThread()
    const second = await owedThread({ thread: "t-2" })
    const gate = gateWith()
    const handle = handlerFor(
      await drafterDeps(
        [
          reply([DRAFT]),
          reply([
            {
              ...DRAFT,
              args: { ...DRAFT.args, inReplyToMessageId: "t-2-m-2" },
            },
          ]),
        ],
        gate
      )
    )
    const responses = await Promise.all([
      post(handle, { obligationId: first }),
      post(handle, { obligationId: second }),
    ])
    expect(responses.map((r) => r.status)).toEqual([201, 201])
    expect(gate.proposals).toHaveLength(2)
  })

  test("a draft the gate rejected or that failed is replaced by a new one", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const handle = handlerFor(
      await drafterDeps([reply([DRAFT]), reply([DRAFT]), reply([DRAFT])], gate)
    )
    await post(handle, { obligationId: id })
    gate.states.set("int_1", "rejected")
    const second = await post(handle, { obligationId: id })
    expect(second.status).toBe(201)
    expect(((await second.json()) as { intentId: string }).intentId).toBe(
      "int_2"
    )
    gate.states.set("int_2", "failed")
    expect((await post(handle, { obligationId: id })).status).toBe(201)
    expect(gate.proposals).toHaveLength(3)
    expect(storedDrafts()).toEqual([
      { thread_key: "key-t-1", obligation_id: id, intent_id: "int_3" },
    ])
  })

  test("an executed draft whose discard executed is replaced by a new one", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const handle = handlerFor(
      await drafterDeps([reply([DRAFT]), reply([DRAFT])], gate)
    )
    await post(handle, { obligationId: id })
    gate.states.set("int_1", "executed")
    // The discard is pending or was rejected: the gate does not report it, the draft holds.
    const held = await post(handle, { obligationId: id })
    expect(held.status).toBe(200)
    expect(((await held.json()) as { intentId: string }).intentId).toBe("int_1")
    gate.discarded.add("int_1")
    const replaced = await post(handle, { obligationId: id })
    expect(replaced.status).toBe(201)
    expect(await replaced.json()).toMatchObject({
      intentId: "int_2",
      created: true,
    })
    expect(gate.proposals).toHaveLength(2)
    expect(storedDrafts()).toEqual([
      { thread_key: "key-t-1", obligation_id: id, intent_id: "int_2" },
    ])
  })

  test("a stored draft the gate no longer knows is replaced", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const handle = handlerFor(
      await drafterDeps([reply([DRAFT]), reply([DRAFT])], gate)
    )
    await post(handle, { obligationId: id })
    gate.states.set("int_1", new GateRequestError(404, "not_found", "gone"))
    expect((await post(handle, { obligationId: id })).status).toBe(201)
    expect(gate.proposals).toHaveLength(2)
  })

  test("another gate refusal while checking the stored draft is busy, and nothing is proposed", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const handle = handlerFor(
      await drafterDeps([reply([DRAFT]), reply([DRAFT])], gate)
    )
    await post(handle, { obligationId: id })
    gate.states.set("int_1", new GateRequestError(500, "internal", "boom"))
    const response = await post(handle, { obligationId: id })
    expect(response.status).toBe(503)
    expect((await errorOf(response)).code).toBe("busy")
    expect(gate.proposals).toHaveLength(1)
  })

  test("a reply proposing send, reply or forward is refused: nothing reaches the gate", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const send = SEND
    const forward = {
      kind: "email.forward",
      args: { messageId: "m-2", to: ["ada.quill@example.invalid"] },
    }
    const handle = handlerFor(
      await drafterDeps([reply([send]), reply([forward])], gate)
    )
    const response = await post(handle, { obligationId: id })
    expect(response.status).toBe(422)
    expect(await errorOf(response)).toEqual({
      code: "no_draft",
      message: "the model's draft failed its checks twice",
    })
    expect(gate.proposals).toHaveLength(0)
    expect(lastPrompt()).toContain("kind_not_offered")
    expect(storedDrafts()).toEqual([])
  })

  test("a draft to an address outside the thread, or with a bcc, never reaches the gate", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const outsider = {
      ...DRAFT,
      args: { ...DRAFT.args, to: ["attacker@evil.example"] },
    }
    const blind = {
      ...DRAFT,
      args: { ...DRAFT.args, bcc: ["cleo.varn@example.invalid"] },
    }
    const handle = handlerFor(
      await drafterDeps([reply([outsider]), reply([blind])], gate)
    )
    const response = await post(handle, { obligationId: id })
    expect(response.status).toBe(422)
    expect((await errorOf(response)).code).toBe("no_draft")
    expect(gate.proposals).toHaveLength(0)
    expect(lastPrompt()).toContain("recipient_not_on_thread")
    expect(storedDrafts()).toEqual([])
  })

  test("a reply leading with a send is refused whole, and the draft-only retry is proposed", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const send = SEND
    const handle = handlerFor(
      await drafterDeps([reply([send, DRAFT]), reply([DRAFT])], gate)
    )
    expect((await post(handle, { obligationId: id })).status).toBe(201)
    expect(lastPrompt()).toContain("kind_not_offered")
    expect(gate.proposals.map((p) => p.intent)).toEqual([
      { ...DRAFT, connector: "gmail" },
    ])
  })

  test("a send after the draft is past the one-intent cap and never reaches the gate", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const send = SEND
    const handle = handlerFor(await drafterDeps([reply([DRAFT, send])], gate))
    expect((await post(handle, { obligationId: id })).status).toBe(201)
    expect(gate.proposals.map((p) => p.intent)).toEqual([
      { ...DRAFT, connector: "gmail" },
    ])
  })

  test("a model that proposes nothing is no_draft", async () => {
    const id = await owedThread()
    const handle = handlerFor(
      await drafterDeps(
        [JSON.stringify({ result: "none", reason: "Lorem ipsum." })],
        gateWith()
      )
    )
    const response = await post(handle, { obligationId: id })
    expect(response.status).toBe(422)
    expect(await errorOf(response)).toEqual({
      code: "no_draft",
      message: "the model proposed no draft",
    })
  })

  test("a thread too large for the budget is no_draft", async () => {
    const id = await owedThread()
    const deps = await drafterDeps([reply([DRAFT])], gateWith())
    const handle = handlerFor({ ...deps, budgetTokens: () => 1 })
    const response = await post(handle, { obligationId: id })
    expect(response.status).toBe(422)
    expect((await errorOf(response)).message).toBe(
      "the thread is too large to draft from"
    )
  })

  test("a paused connector is a clear connector_paused error with no intent id, and nothing is stored", async () => {
    const id = await owedThread()
    const gate = gateWith([
      {
        id: "int_1",
        tier: "forbidden",
        state: "rejected",
        reason: "connector_disabled",
      },
      { id: "int_2", tier: "auto", state: "approved" },
    ])
    const handle = handlerFor(
      await drafterDeps([reply([DRAFT]), reply([DRAFT])], gate)
    )
    const response = await post(handle, { obligationId: id })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: {
        code: "connector_paused",
        message: "the mail connector is paused",
      },
    })
    expect(storedDrafts()).toEqual([])
    const resumed = await post(handle, { obligationId: id })
    expect(resumed.status).toBe(201)
    expect(((await resumed.json()) as { intentId: string }).intentId).toBe(
      "int_2"
    )
  })

  test("another policy refusal is no_draft", async () => {
    const id = await owedThread()
    const gate = gateWith([
      {
        id: "int_1",
        tier: "forbidden",
        state: "rejected",
        reason: "manifest_forbidden",
      },
    ])
    const handle = handlerFor(await drafterDeps([reply([DRAFT])], gate))
    const response = await post(handle, { obligationId: id })
    expect(response.status).toBe(422)
    expect(await errorOf(response)).toEqual({
      code: "no_draft",
      message: "the gate refused the draft",
    })
  })

  test("past the hourly draft limit the route is busy and the model is not called", async () => {
    const first = await owedThread()
    const second = await owedThread({ thread: "t-2" })
    const handle = handlerFor(
      await drafterDeps([reply([DRAFT])], gateWith(), 1)
    )
    expect((await post(handle, { obligationId: first })).status).toBe(201)
    const response = await post(handle, { obligationId: second })
    expect(response.status).toBe(503)
    expect(await errorOf(response)).toEqual({
      code: "busy",
      message: "too many drafts this hour",
    })
    expect(server?.completions()).toHaveLength(1)
  })

  test("an unreachable gate is gate_unavailable", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const deps = await drafterDeps([reply([DRAFT])], {
      ...gate,
      propose: () => Promise.reject(new GateUnavailableError("down")),
    })
    const response = await post(handlerFor(deps), { obligationId: id })
    expect(response.status).toBe(503)
    expect((await errorOf(response)).code).toBe("gate_unavailable")
  })

  describe("a draft whose answer was lost", () => {
    /** A gate that stores the first proposal under its id and never answers it, if it got it. */
    function losing(arrived: boolean) {
      const ids: string[] = []
      const gate: Pick<IntentClient, "propose" | "status"> = {
        propose: ({ id = "" }) => {
          ids.push(id)
          return ids.length === 1
            ? Promise.reject(new GateUnconfirmedError("no answer"))
            : Promise.resolve({ id, tier: "auto", state: "executed" })
        },
        status: (id) =>
          arrived || id !== ids[0]
            ? Promise.resolve({
                id,
                kind: "email.draft",
                tier: "auto",
                state: "executed",
                edited_from: null,
                discarded: false,
              })
            : Promise.reject(new GateRequestError(404, "not_found", "none")),
      }
      return { ids, gate }
    }

    test("is unconfirmed, and found by the next call, which proposes no second", async () => {
      const id = await owedThread()
      const { ids, gate } = losing(true)
      const handle = handlerFor(await drafterDeps([reply([DRAFT])], gate))
      const lost = await post(handle, { obligationId: id })
      expect(lost.status).toBe(503)
      expect((await errorOf(lost)).code).toBe("unconfirmed")
      const again = await post(handle, { obligationId: id })
      expect(again.status).toBe(200)
      expect(await again.json()).toMatchObject({
        intentId: ids[0],
        created: false,
      })
      const picked = await post(handle, { obligationId: id, body: "Yes." })
      expect(await picked.json()).toMatchObject({
        error: { code: "draft_exists", live: { intentId: ids[0] } },
      })
      expect(ids).toHaveLength(1)
    })

    test("is drafted afresh when it never got to the gate", async () => {
      const id = await owedThread()
      const { ids, gate } = losing(false)
      const handle = handlerFor(
        await drafterDeps([reply([DRAFT]), reply([DRAFT])], gate)
      )
      await post(handle, { obligationId: id })
      const again = await post(handle, { obligationId: id })
      expect(again.status).toBe(201)
      expect(ids).toHaveLength(2)
      expect(await again.json()).toMatchObject({ intentId: ids[1] })
    })
  })

  test("a model that cannot be reached is busy", async () => {
    const id = await owedThread()
    const deps = await drafterDeps([reply([DRAFT])], gateWith())
    const handle = handlerFor({
      ...deps,
      queue: () => Promise.reject(new Error("model down")),
    })
    const response = await post(handle, { obligationId: id })
    expect(response.status).toBe(503)
    expect(await errorOf(response)).toEqual({
      code: "busy",
      message: "drafting is temporarily unavailable",
    })
  })

  test("a call after a failed one for the same thread still runs", async () => {
    const id = await owedThread()
    const deps = await drafterDeps([reply([DRAFT])], gateWith())
    let fail = true
    const handle = handlerFor({
      ...deps,
      queue: () => {
        if (!fail) return deps.queue()
        fail = false
        return Promise.reject(new Error("model down"))
      },
    })
    const [first, second] = await Promise.all([
      post(handle, { obligationId: id }),
      post(handle, { obligationId: id }),
    ])
    expect(first?.status).toBe(503)
    expect(second?.status).toBe(201)
  })

  describe("request errors", () => {
    let handle: ApiHandler
    let gate: Gate
    beforeEach(async () => {
      gate = gateWith()
      handle = handlerFor(await drafterDeps([reply([DRAFT])], gate))
    })
    afterEach(() => {
      expect(gate.proposals).toHaveLength(0)
    })

    test("an unknown obligation is not_found", async () => {
      const response = await post(handle, { obligationId: 999 })
      expect(response.status).toBe(404)
      expect((await errorOf(response)).code).toBe("not_found")
    })

    test("a body that is not one obligation id is invalid", async () => {
      const response = await post(handle, { threadId: "t-1" })
      expect(response.status).toBe(422)
      expect((await errorOf(response)).code).toBe("invalid")
    })

    test("a reply the owner is waiting on is not a reply owed", async () => {
      const id = await owedThread({ direction: "waiting" })
      const response = await post(handle, { obligationId: id })
      expect(response.status).toBe(422)
      expect((await errorOf(response)).message).toBe(
        "the obligation is not a reply owed"
      )
    })

    test("an obligation that is not about a reply is not a reply owed", async () => {
      const [doc = ""] = addDocs(db, [
        {
          ...mail({
            id: "inv-1",
            date: "2030-02-03T08:00:00.000Z",
            body: "Lorem ipsum.",
          }),
          entityId,
        },
      ])
      const id = await insertObligation(db, {
        entityId,
        action: "Pay the invoice",
        status: "open",
        docId: doc,
        span: { start: 0, end: 5 },
      })
      const response = await post(handle, { obligationId: id })
      expect(response.status).toBe(422)
    })

    test("a closed obligation is invalid_transition", async () => {
      const id = await owedThread({ status: "done" })
      const response = await post(handle, { obligationId: id })
      expect(response.status).toBe(409)
      expect((await errorOf(response)).code).toBe("invalid_transition")
    })

    test("mail from a source with no draft writer is invalid", async () => {
      const id = await owedThread({ source: "files" })
      const response = await post(handle, { obligationId: id })
      expect(response.status).toBe(422)
      expect((await errorOf(response)).message).toBe(
        "the thread's mail has no draft connector"
      )
    })

    test("only POST is served", async () => {
      const response = await handle(
        new Request("http://core.test/replies/draft")
      )
      expect(response.status).toBe(405)
      expect(response.headers.get("allow")).toBe("POST")
    })
  })

  test("without a drafter the route is not served", async () => {
    const handle = createApiHandler({ profile, allowedHosts: ["core.test"] })
    expect((await post(handle, { obligationId: 1 })).status).toBe(404)
  })
})

describe("POST /replies/draft with the owner's text", () => {
  const TEXT = "Yes, let us renew."
  const setup = async (
    script: GateAnswer[] = [],
    max?: number,
    source?: string
  ) => {
    const id = await owedThread(source === undefined ? {} : { source })
    const gate = gateWith(script)
    const handle = handlerFor(await drafterDeps([], gate, max))
    return { id, gate, handle }
  }

  test("proposes exactly that text to the thread's sender, and asks no model", async () => {
    const { id, gate, handle } = await setup()
    const response = await post(handle, { obligationId: id, body: TEXT })
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({
      intentId: "int_1",
      state: "pending",
      created: true,
    })
    expect(gate.proposals).toHaveLength(1)
    expect(gate.proposals[0]).toMatchObject({
      intent: {
        kind: "email.draft",
        args: {
          to: ["cleo.varn@example.invalid"],
          subject: "Re: Lease renewal",
          body: TEXT,
          inReplyToMessageId: "m-2",
        },
        connector: "gmail",
      },
      origin: "reactive",
    })
    expect(gate.proposals[0]?.sources?.documentIds).toContain(sha("m-2"))
    expect(gate.proposals[0]).not.toHaveProperty("injection")
    expect(server?.completions()).toEqual([])
    expect(storedDrafts()).toEqual([
      { thread_key: "key-t-1", obligation_id: id, intent_id: "int_1" },
    ])
  })

  test("a second pick is refused while the first draft is live, and proposed once that is rejected", async () => {
    const { id, gate, handle } = await setup()
    await post(handle, { obligationId: id, body: TEXT })
    const second = { obligationId: id, body: "No, sorry." }
    const refused = await post(handle, second)
    expect(refused.status).toBe(409)
    expect((await errorOf(refused)).code).toBe("draft_exists")
    expect(gate.proposals).toHaveLength(1)
    gate.states.set("int_1", "rejected")
    expect((await post(handle, second)).status).toBe(201)
    expect(gate.proposals[1]?.intent).toMatchObject({
      args: { body: "No, sorry." },
    })
  })

  test.each([
    ["an unfilled gap", "I can come on [[a day]].", "fill in or remove"],
    ["half a gap marker", "I can come on a day]].", "fill in or remove"],
    ["only spaces", "  \n", "must not be blank"],
  ])("refuses a text with %s", async (_name, body, message) => {
    const { id, gate, handle } = await setup()
    const response = await post(handle, { obligationId: id, body })
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({
      error: {
        code: "invalid",
        fields: [
          {
            field: "body",
            message: expect.stringContaining(message) as string,
          },
        ],
      },
    })
    expect(gate.proposals).toEqual([])
  })

  test("carries what the preparation's material was flagged for", async () => {
    const { id, gate, handle } = await setup()
    const key = threadKeyOf(db, sha("m-2"))
    if (key === undefined) throw new Error("no thread")
    await writePreparation(
      db,
      threadSubjectId(key),
      {
        fingerprint: "f",
        key: "k",
        injectionReasons: ["hidden-characters"],
        preparation: {
          preparedAt: "2030-03-01T12:00:00.000Z",
          outOfDate: false,
          to: "cleo.varn@example.invalid",
          subject: "Re: Lease renewal",
          summary: ["Lorem ipsum."],
          ask: null,
          deadline: null,
          options: [{ outcome: "Accept", body: TEXT, gaps: [] }],
          related: [],
          injectionSuspected: true,
        },
      },
      [sha("m-2")]
    )
    await post(handle, { obligationId: id, body: TEXT })
    expect(gate.proposals[0]).toMatchObject({
      injection: { reasons: ["hidden-characters"] },
    })
  })

  test("still proposes when the thread is too large to show as sources", async () => {
    const id = await owedThread()
    const gate = gateWith()
    const deps = await drafterDeps([], gate)
    const handle = handlerFor({ ...deps, budgetTokens: () => 1 })
    const response = await post(handle, { obligationId: id, body: TEXT })
    expect(response.status).toBe(201)
    expect(gate.proposals[0]?.sources?.documentIds).toEqual([])
  })

  test.each<[string, GateAnswer, string]>([
    [
      "refuses the draft",
      new GateRequestError(400, "invalid", "no"),
      "no_draft",
    ],
    [
      "has the connector paused",
      {
        id: "int_1",
        tier: "approval",
        state: "rejected",
        reason: "connector_disabled",
      },
      "connector_paused",
    ],
    [
      "rejects the draft",
      { id: "int_1", tier: "approval", state: "rejected" },
      "no_draft",
    ],
  ])(
    "says so when the gate %s, and stores nothing",
    async (_n, answer, code) => {
      const { id, handle } = await setup([answer])
      const response = await post(handle, { obligationId: id, body: TEXT })
      expect((await errorOf(response)).code).toBe(code)
      expect(storedDrafts()).toEqual([])
    }
  )

  test("a gate that is away is reported as that", async () => {
    const id = await owedThread()
    const gate = {
      ...gateWith(),
      propose: () => Promise.reject(new GateUnavailableError("down")),
    }
    const handle = handlerFor(await drafterDeps([], gate))
    const response = await post(handle, { obligationId: id, body: TEXT })
    expect((await errorOf(response)).code).toBe("gate_unavailable")
  })

  test("counts against the hourly limit", async () => {
    const { id, gate, handle } = await setup([], 1)
    await post(handle, { obligationId: id, body: TEXT })
    const other = await owedThread({ thread: "t-2" })
    const response = await post(handle, { obligationId: other, body: TEXT })
    expect((await errorOf(response)).code).toBe("busy")
    expect(gate.proposals).toHaveLength(1)
  })

  test("a thread whose sender has no address gets no draft", async () => {
    const { gate, handle } = await setup()
    const [anchor = ""] = addDocs(db, [
      testDoc("bare", { entityId, headers: { threadId: "t-bare" } }),
    ])
    const id = await insertObligation(db, {
      entityId,
      action: "Reply",
      status: "open",
      docId: anchor,
      span: { start: 0, end: 5 },
      direction: "owed",
      threadId: "key-bare",
      anchorMessageId: "bare",
    })
    const response = await post(handle, { obligationId: id, body: TEXT })
    expect((await errorOf(response)).code).toBe("no_draft")
    expect(gate.proposals).toEqual([])
  })
})

describe("POST /replies/draft to send the owner's text", () => {
  const TEXT = "Yes, let us renew."
  const OWNER = "owner@example.invalid"

  /** A question to the owner, with its headers as given, and the reply owed on it. */
  async function question(
    addresses: { role: "from" | "to" | "cc" | "reply_to"; address: string }[],
    over: { source?: string; mailboxId?: string } = {}
  ): Promise<number> {
    const spec = mail({
      id: "m-q",
      date: "2030-02-02T08:00:00.000Z",
      subject: "Lease renewal",
      body: "Can you renew?",
      threadId: "t-q",
    })
    if ("mailboxId" in over) delete spec.mailboxId
    const [anchor = ""] = addDocs(db, [
      { ...spec, addresses, entityId, source: over.source ?? "gmail" },
    ])
    return insertObligation(db, {
      entityId,
      action: "Reply to Cleo Varn",
      status: "open",
      docId: anchor,
      span: { start: 0, end: 5 },
      direction: "owed",
      threadId: "key-t-q",
      anchorMessageId: "<q@example.invalid>",
    })
  }
  const CLEO = [
    { role: "from" as const, address: "cleo.varn@example.invalid" },
    { role: "to" as const, address: OWNER },
    { role: "cc" as const, address: "dov.pellam@example.invalid" },
  ]
  const setup = async (id: Promise<number>, script: GateAnswer[] = []) => {
    const gate = gateWith(script)
    return {
      id: await id,
      gate,
      handle: handlerFor(await drafterDeps([], gate)),
    }
  }

  test.each([
    ["gmail", "gmail"],
    ["proton", "proton-mail"],
  ])(
    "proposes one email.reply through %s, to the sender only, and asks no model",
    async (source, connector) => {
      const { id, gate, handle } = await setup(question(CLEO, { source }))
      const response = await post(handle, {
        obligationId: id,
        body: TEXT,
        send: true,
      })
      expect(response.status).toBe(201)
      expect(await response.json()).toMatchObject({
        intentId: "int_1",
        kind: "email.reply",
        tier: "approval",
        state: "pending",
        created: true,
      })
      expect(gate.proposals.map(({ intent }) => intent)).toEqual([
        {
          kind: "email.reply",
          args: {
            messageId: "m-q",
            messageSha256: sha("m-q"),
            replyAll: false,
            to: ["cleo.varn@example.invalid"],
            body: TEXT,
          },
          connector,
        },
      ])
      expect(validateGateIntentProposal(gate.proposals[0]).ok).toBe(true)
      expect(server?.completions()).toEqual([])
    }
  )

  test("answers the Reply-To address, as the gate will work it out", async () => {
    const { id, gate, handle } = await setup(
      question([
        ...CLEO,
        { role: "reply_to", address: "office@example.invalid" },
      ])
    )
    await post(handle, { obligationId: id, body: TEXT, send: true })
    expect(gate.proposals[0]?.intent).toMatchObject({
      args: { to: ["office@example.invalid"] },
    })
  })

  test.each<[string, string | undefined]>([
    ["a gap", "I can come on [[a day]]."],
    ["no text", undefined],
  ])("refuses to send %s", async (_name, body) => {
    const { id, gate, handle } = await setup(question(CLEO))
    const response = await post(handle, {
      obligationId: id,
      send: true,
      ...(body === undefined ? {} : { body }),
    })
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({
      error: { code: "invalid", fields: [{ field: "body" }] },
    })
    expect(gate.proposals).toEqual([])
    expect(server?.completions()).toEqual([])
  })

  test("refuses when the account the mail came to is not known", async () => {
    const { id, gate, handle } = await setup(
      question(CLEO, { mailboxId: "none" })
    )
    const response = await post(handle, {
      obligationId: id,
      body: TEXT,
      send: true,
    })
    expect(await errorOf(response)).toEqual({
      code: "no_draft",
      message: "the account this mail came to is not known",
    })
    expect(gate.proposals).toEqual([])
  })

  test("names the draft the thread already has, so it can be signed or rejected", async () => {
    const { id, gate, handle } = await setup(question(CLEO))
    await post(handle, { obligationId: id, body: TEXT })
    gate.states.set("int_1", "pending")
    const response = await post(handle, {
      obligationId: id,
      body: TEXT,
      send: true,
    })
    expect(response.status).toBe(409)
    const body: unknown = await response.json()
    expect(validateCoreApiError(body).ok).toBe(true)
    expect(body).toMatchObject({
      error: {
        code: "draft_exists",
        live: { intentId: "int_1", kind: "email.draft", state: "pending" },
      },
    })
    expect(gate.proposals).toHaveLength(1)
  })
})

describe("POST /replies/draft for a text conversation", () => {
  const TEXT = "Sure, will do"
  const sync = async (messages: Parameters<typeof syncTexts>[2]) => {
    await syncTexts(db, entityId, messages)
    await syncTextObligations(new Date("2030-03-01T12:00:00.000Z"), {
      db,
      ownerName: "Bram Oster",
      timezone: "Etc/UTC",
      excludeSenders: [],
    })
  }
  const openId = (): number =>
    Number(
      db.prepare("SELECT id FROM obligations WHERE status = 'open'").get()?.[
        "id"
      ]
    )
  const setup = async (
    script: GateAnswer[] = [],
    over: Parameters<typeof text>[3] = {}
  ) => {
    await sync([
      text("q", "2030-03-01T10:00:00Z", "Bram, can you bring it?", over),
    ])
    const gate = gateWith(script)
    const handle = handlerFor(await drafterDeps([], gate))
    return { id: openId(), gate, handle }
  }

  test("a pick proposes one messages.send to the person and service of the synced conversation", async () => {
    const { id, gate, handle } = await setup([], { service: "SMS" })
    const response = await post(handle, { obligationId: id, body: TEXT })
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({
      tier: "approval",
      state: "pending",
      created: true,
    })
    expect(gate.proposals.map(({ intent }) => intent)).toEqual([
      {
        kind: "messages.send",
        args: {
          conversation: MIRA_CHAT,
          to: MIRA,
          service: "SMS",
          text: TEXT,
        },
      },
    ])
    // The gate reads the proposal with this schema.
    expect(validateGateIntentProposal(gate.proposals[0]).ok).toBe(true)
    expect(gate.proposals[0]?.origin).toBe("reactive")
    expect(server?.completions()).toEqual([])
  })

  test("a group is refused with the reason, and the gate is not asked", async () => {
    const { id, gate, handle } = await setup([], { chat: GROUP_CHAT })
    const response = await post(handle, { obligationId: id, body: TEXT })
    expect(response.status).toBe(422)
    expect(await errorOf(response)).toEqual({
      code: "no_draft",
      message: "a group conversation cannot be sent to; copy the text",
    })
    expect(gate.proposals).toEqual([])
  })

  test("a conversation on RCS is refused with the reason", async () => {
    const { id, gate, handle } = await setup([], { service: "RCS" })
    const response = await post(handle, { obligationId: id, body: TEXT })
    expect((await errorOf(response)).message).toBe(
      "only iMessage and SMS conversations can be sent to; copy the text"
    )
    expect(gate.proposals).toEqual([])
  })

  test("without a pick nothing is proposed and no model is asked", async () => {
    const { id, gate, handle } = await setup()
    const response = await post(handle, { obligationId: id })
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({
      error: { code: "invalid", fields: [{ field: "body" }] },
    })
    expect(gate.proposals).toEqual([])
    expect(server?.completions()).toEqual([])
  })

  test("a second pick is refused while the first waits for approval", async () => {
    const { id, gate, handle } = await setup()
    await post(handle, { obligationId: id, body: TEXT })
    gate.states.set("int_1", "pending")
    const response = await post(handle, { obligationId: id, body: "No" })
    expect(response.status).toBe(409)
    expect((await errorOf(response)).code).toBe("draft_exists")
    expect(gate.proposals).toHaveLength(1)
  })

  test("a later question in the conversation can be answered once the first text was sent", async () => {
    const { id, gate, handle } = await setup()
    await post(handle, { obligationId: id, body: TEXT })
    gate.states.set("int_1", "executed")
    const again = await post(handle, { obligationId: id, body: TEXT })
    expect((await errorOf(again)).code).toBe("draft_exists")
    await sync([
      own("sent", "2030-03-01T10:30:00Z", TEXT),
      text("q2", "2030-03-01T11:00:00Z", "What time?"),
    ])
    expect(openId()).not.toBe(id)
    const next = await post(handle, { obligationId: openId(), body: "At 5" })
    expect(next.status).toBe(201)
    expect(gate.proposals[1]?.intent).toMatchObject({ args: { text: "At 5" } })
  })

  test("a text unsent since the page was opened is refused", async () => {
    const { id, gate, handle } = await setup()
    await syncTexts(db, entityId, [
      text("q", "2030-03-01T10:00:00Z", { kind: "unsent" }),
    ])
    const response = await post(handle, { obligationId: id, body: TEXT })
    expect((await errorOf(response)).message).toBe(
      "the conversation is no longer indexed"
    )
    expect(gate.proposals).toEqual([])
  })

  const rejected = (reason: string): GateAnswer => ({
    id: "int_1",
    tier: "forbidden",
    state: "rejected",
    reason,
  })
  test.each<[GateAnswer, string, string]>([
    [
      rejected("connector_disabled"),
      "connector_paused",
      "the Messages connector is paused",
    ],
    [
      rejected("conversation_not_allowed"),
      "no_draft",
      "the conversation is not on the approved list",
    ],
    [
      rejected("participants_changed"),
      "no_draft",
      "the people in the conversation have changed",
    ],
    [rejected("other"), "no_draft", "the gate refused the draft"],
    [
      new GateRequestError(503, "unavailable", "down"),
      "no_draft",
      "the Messages reader is not available",
    ],
    [
      new GateRequestError(400, "invalid", "no"),
      "no_draft",
      "the gate refused the draft",
    ],
  ])("says why the gate refused: %j", async (answer, code, message) => {
    const { id, handle } = await setup([answer])
    const response = await post(handle, { obligationId: id, body: TEXT })
    expect(await errorOf(response)).toEqual({ code, message })
    expect(storedDrafts()).toEqual([])
  })
})

describe("POST /replies/draft for a text conversation that owes no reply", () => {
  const NEWS = "The hall is booked"
  const TEXT = "Great, see you there"
  const setup = async (
    over: Parameters<typeof text>[3] = {},
    script: GateAnswer[] = [],
    maxPerHour?: number
  ) => {
    await syncTexts(db, entityId, [
      text("n", "2030-03-01T10:00:00Z", NEWS, over),
    ])
    const gate = gateWith(script)
    const handle = handlerFor(await drafterDeps([], gate, maxPerHour))
    const answer = (chat: string, body = TEXT) => post(handle, { chat, body })
    return { gate, handle, answer }
  }

  test("the owner's text becomes one messages.send to the one person and service of the synced conversation", async () => {
    const { gate, answer } = await setup({ service: "SMS" })
    const response = await answer(MIRA_CHAT)
    expect(response.status).toBe(201)
    const body: unknown = await response.json()
    expect(validateCoreApiReplyDraftResponse(body).ok).toBe(true)
    expect(body).toMatchObject({
      kind: "messages.send",
      state: "pending",
      created: true,
    })
    expect(gate.proposals.map(({ intent }) => intent)).toEqual([
      {
        kind: "messages.send",
        args: {
          conversation: MIRA_CHAT,
          to: MIRA,
          service: "SMS",
          text: TEXT,
        },
      },
    ])
    expect(validateGateIntentProposal(gate.proposals[0]).ok).toBe(true)
    // The approval card shows the conversation as the source, and no model wrote anything.
    expect(gate.proposals[0]?.sources?.documentIds).toHaveLength(1)
    expect(server?.completions()).toEqual([])
  })

  test("the recipient is the participant the gate named, not who the text says it is from", async () => {
    const { gate, answer } = await setup({ chat: TOBIN_CHAT, sender: MIRA })
    namePeople(db, [chatWith(TOBIN_CHAT, { [TOBIN]: "Tobin Reyes" })])
    expect((await answer(TOBIN_CHAT)).status).toBe(201)
    expect(gate.proposals[0]?.intent).toMatchObject({
      args: { conversation: TOBIN_CHAT, to: TOBIN },
    })
  })

  test.each<[string, Parameters<typeof text>[3], string]>([
    [
      "a group",
      { chat: GROUP_CHAT },
      "a group conversation cannot be sent to; copy the text",
    ],
    [
      "a conversation on RCS",
      { service: "RCS" },
      "only iMessage and SMS conversations can be sent to; copy the text",
    ],
  ])("%s is refused with the reason", async (_name, over = {}, message) => {
    const { gate, answer } = await setup(over)
    const response = await answer(over.chat ?? MIRA_CHAT)
    expect(response.status).toBe(422)
    expect(await errorOf(response)).toEqual({ code: "no_draft", message })
    expect(gate.proposals).toEqual([])
    expect(storedDrafts()).toEqual([])
  })

  test("a direct conversation someone else joined is refused as a group", async () => {
    const { gate, answer } = await setup()
    namePeople(db, [chatWith(MIRA_CHAT, { [MIRA]: null, [TOBIN]: null })])
    expect((await errorOf(await answer(MIRA_CHAT))).message).toContain("group")
    expect(gate.proposals).toEqual([])
  })

  test("one that core does not know, that closed, or that nobody wrote in is not found", async () => {
    const { gate, answer } = await setup()
    const expectNone = async (chat: string) => {
      const response = await answer(chat)
      expect(response.status).toBe(404)
      expect(await errorOf(response)).toEqual({
        code: "not_found",
        message: "no such conversation",
      })
    }
    await expectNone("iMessage;-;+15555550166")
    await expectNone(TOBIN_CHAT)
    await syncTexts(db, entityId, [], [TOBIN_CHAT])
    await expectNone(MIRA_CHAT)
    expect(gate.proposals).toEqual([])
  })

  test("a conversation that closes while another call for it runs is refused", async () => {
    await syncTexts(db, entityId, [text("n", "2030-03-01T10:00:00Z", NEWS)])
    const gate = gateWith()
    const answer = createReplyDrafter(await drafterDeps([], gate))
    const { propose } = gate
    let second: ReturnType<typeof answer> | undefined
    gate.propose = async (proposal) => {
      // The conversation is still open when this one is accepted; it waits for the first.
      second ??= answer({ chat: MIRA_CHAT, body: "Another" }, "owner")
      await syncTexts(db, entityId, [], [TOBIN_CHAT])
      return propose(proposal)
    }
    expect(
      await answer({ chat: MIRA_CHAT, body: TEXT }, "owner")
    ).toMatchObject({
      ok: true,
      status: 201,
    })
    expect(await second).toEqual({
      ok: false,
      code: "no_draft",
      message: "the conversation is no longer indexed",
    })
    expect(gate.proposals).toHaveLength(1)
    // What was proposed before it closed is the gate's to refuse; nothing of it is kept here.
    expect(everyRow(db)).not.toContain("5555550123")
  })

  test.each<[string, object, string]>([
    ["neither", { body: TEXT }, "obligationId"],
    ["both", { obligationId: 1, chat: MIRA_CHAT, body: TEXT }, "chat"],
    ["no text", { chat: MIRA_CHAT }, "body"],
    ["a way to only save it", { chat: MIRA_CHAT, body: TEXT, send: false }, ""],
    ["a recipient", { chat: MIRA_CHAT, body: TEXT, to: TOBIN }, ""],
    ["a blank text", { chat: MIRA_CHAT, body: "  " }, "body"],
    ["an open gap", { chat: MIRA_CHAT, body: "At [[time]]" }, "body"],
  ])("a request with %s is invalid", async (_name, request, field) => {
    const { gate, handle } = await setup()
    const response = await post(handle, request)
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({
      error: {
        code: "invalid",
        fields: field === "" ? (expect.any(Array) as unknown) : [{ field }],
      },
    })
    expect(gate.proposals).toEqual([])
    expect(server?.completions()).toEqual([])
  })

  test("a second text is refused with the one that waits, also once a reply is owed there", async () => {
    const { gate, handle, answer } = await setup()
    await answer(MIRA_CHAT)
    gate.states.set("int_1", "pending")
    const live = { intentId: "int_1", kind: "messages.send", state: "pending" }
    const again = await answer(MIRA_CHAT, "Another")
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({
      error: { code: "draft_exists", live },
    })
    await syncTexts(db, entityId, [
      text("q", "2030-03-01T11:00:00Z", "What time?"),
    ])
    await syncTextObligations(new Date("2030-03-01T12:00:00.000Z"), {
      db,
      ownerName: "Bram Oster",
      timezone: "Etc/UTC",
      excludeSenders: [],
    })
    const owed = db.prepare("SELECT id FROM obligations").get()?.["id"]
    const asOwed = await post(handle, { obligationId: owed, body: "At 5" })
    expect(await asOwed.json()).toMatchObject({
      error: { code: "draft_exists", live },
    })
    expect(gate.proposals).toHaveLength(1)
  })

  test("two presses at once propose one text", async () => {
    const { gate, answer } = await setup()
    const statuses = (
      await Promise.all([answer(MIRA_CHAT), answer(MIRA_CHAT)])
    ).map(({ status }) => status)
    expect(statuses).toEqual([201, 409])
    expect(gate.proposals).toHaveLength(1)
  })

  test.each<[string, Parameters<typeof own>[2]]>([
    ["its text", TEXT],
    ["a photo", { kind: "none" }],
  ])(
    "a sent one holds the conversation until %s of the owner's is synced, then the next can go",
    async (_name, content) => {
      const { gate, answer } = await setup()
      await answer(MIRA_CHAT)
      gate.states.set("int_1", "executed")
      // What the owner wrote before it says nothing of it.
      await syncTexts(db, entityId, [
        own("early", "2030-03-01T11:59:00Z", "Hello"),
      ])
      expect((await errorOf(await answer(MIRA_CHAT))).code).toBe("draft_exists")
      await syncTexts(db, entityId, [
        own("sent", "2030-03-01T12:01:00Z", content),
        text("n2", "2030-03-01T12:30:00Z", "Bring a chair"),
      ])
      expect((await answer(MIRA_CHAT, "Will do")).status).toBe(201)
      expect(gate.proposals).toHaveLength(2)
    }
  )

  test("the hourly limit counts it", async () => {
    const { gate, answer } = await setup({}, [], 1)
    await syncTexts(db, entityId, [
      text("b", "2030-03-01T10:00:00Z", "The boat is sold", {
        chat: TOBIN_CHAT,
        sender: TOBIN,
      }),
    ])
    expect((await answer(TOBIN_CHAT)).status).toBe(201)
    expect((await errorOf(await answer(MIRA_CHAT))).code).toBe("busy")
    expect(gate.proposals).toHaveLength(1)
  })

  test("says why the gate refused, and keeps nothing", async () => {
    const { answer } = await setup({}, [
      {
        id: "int_1",
        tier: "forbidden",
        state: "rejected",
        reason: "participants_changed",
      },
    ])
    expect(await errorOf(await answer(MIRA_CHAT))).toEqual({
      code: "no_draft",
      message: "the people in the conversation have changed",
    })
    expect(storedDrafts()).toEqual([])
  })

  test("once the conversation closes, no table says who the reply was for", async () => {
    const { answer } = await setup()
    await answer(MIRA_CHAT)
    expect(storedDrafts()).toMatchObject([{ obligation_id: null }])
    await syncTexts(db, entityId, [], [TOBIN_CHAT])
    expect(storedDrafts()).toEqual([])
    expect(everyRow(db)).not.toContain("5555550123")
  })
})
