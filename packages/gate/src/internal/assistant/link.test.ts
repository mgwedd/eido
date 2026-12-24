import { afterEach, describe, expect, it } from "vitest"
import { validateGateAssistantLink } from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import type { GateRequest } from "../http"
import { auditRows, loggedText, setup } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import {
  ASSISTANT_LINK_PATH,
  ASSISTANT_TOKEN_KEY,
  assistantLinkRoute,
  lastToolCall,
  tokenSha256,
} from "./link"

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

const post = (path = ASSISTANT_LINK_PATH, method = "POST"): GateRequest => ({
  method,
  path,
  query: new URLSearchParams(),
  headers: {},
  body: () => Promise.resolve({ ok: true, text: "" }),
})

describe("assistantLinkRoute", () => {
  it("stores a new token in the vault and returns only its SHA-256", async () => {
    current = setup()
    const vault = new InMemoryVault()
    const reply = await assistantLinkRoute(post(), { db: current.db, vault })
    expect(reply?.status).toBe(201)
    const body = validateGateAssistantLink(reply?.body)
    if (!body.ok) throw new Error("not a link reply")
    const token = await vault.get(ASSISTANT_TOKEN_KEY)
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(body.value.tokenSha256).toBe(tokenSha256(token ?? ""))
    expect(JSON.stringify(reply)).not.toContain(token ?? "missing")
    expect(loggedText(current.db)).not.toContain(token ?? "missing")
    expect(auditRows(current.db).at(-1)).toMatchObject({
      actor: "owner",
      action: "assistant.link_token.issued",
      target: "assistant-relay",
    })
  })

  it("replaces the token on each call", async () => {
    current = setup()
    const vault = new InMemoryVault()
    await assistantLinkRoute(post(), { db: current.db, vault })
    const first = await vault.get(ASSISTANT_TOKEN_KEY)
    await assistantLinkRoute(post(), { db: current.db, vault })
    expect(await vault.get(ASSISTANT_TOKEN_KEY)).not.toBe(first)
  })

  it("answers 503 without a vault and leaves other routes alone", async () => {
    current = setup()
    expect((await assistantLinkRoute(post(), { db: current.db }))?.status).toBe(
      503
    )
    expect(
      await assistantLinkRoute(post(ASSISTANT_LINK_PATH, "GET"), {
        db: current.db,
      })
    ).toBeUndefined()
    expect(
      await assistantLinkRoute(post("/enrolment-codes"), { db: current.db })
    ).toBeUndefined()
  })
})

describe("lastToolCall", () => {
  it("is the time of the last tool call in the activity log, and of nothing else", () => {
    current = setup()
    const { db } = current
    expect(lastToolCall(db)).toBeUndefined()
    const detailHash = payloadHash({})
    append(db, {
      actor: "data-plane",
      action: "assistant.tool_call.ok",
      target: "things_list",
      detailHash,
    })
    const called = auditRows(db).at(-1)?.seq
    append(db, {
      actor: "owner",
      action: "assistant.link_token.issued",
      target: "assistant-relay",
      detailHash,
    })
    const ts = db
      .prepare("SELECT ts FROM audit_log WHERE seq = ?")
      .get(called ?? 0)?.["ts"]
    expect(lastToolCall(db)).toBe(Date.parse(String(ts)))
  })
})
