// @vitest-environment happy-dom
/* eslint-disable @typescript-eslint/require-await -- fetch and passkey stubs return promises */
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  checkAccessPrepared,
  draftChanged,
  draftFromView,
  loadAssistantAccess,
  signAssistantAccess,
  tableFromDraft,
  withApproval,
  withToggle,
} from "@/lib/assistant-access"
import { FAKE_ASSERTION, FakeCredential, stubPasskey } from "./admin-webauthn"
import {
  accessPrepared,
  accessTable,
  accessView,
  emailView,
  signedEmailRules,
  signedEmailView,
  suggestedEmailRules,
} from "./fixtures/assistant-access"

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status })
}

function stubGate(prepare: Response, complete: Response = json(200, {})) {
  const calls: { url: string; body: unknown }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({
        url,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      })
      return url.endsWith("/prepare") ? prepare : complete
    })
  )
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("the table to sign", () => {
  it("lists every tool, with an approval mode only on the proposal tool", () => {
    expect(tableFromDraft(accessView, draftFromView(accessView))).toEqual(
      accessTable
    )
  })

  it("carries the owner's switches and approval choice", () => {
    const draft = {
      tools: {
        ...draftFromView(accessView).tools,
        calendar_events: { enabled: true, approval: "each" as const },
        propose_things_todo: { enabled: true, approval: "policy" as const },
      },
    }
    const table = tableFromDraft(accessView, draft)
    expect(table.tools[2]).toEqual({ name: "calendar_events", enabled: true })
    expect(table.tools[4]).toEqual({
      name: "propose_things_todo",
      enabled: true,
      approval: "policy",
    })
    expect(draftChanged(accessView, draft)).toBe(true)
    expect(draftChanged(accessView, draftFromView(accessView))).toBe(false)
  })
})

describe("the run without asking mode", () => {
  const autoTable = {
    tools: [
      ...accessTable.tools.slice(0, 4),
      { name: "propose_things_todo", enabled: true, approval: "auto" as const },
    ],
  }
  // Hash and challenge from Python hashlib over `autoTable`.
  const autoPrepared = {
    ...accessPrepared,
    payloadHash:
      "cc20a8adbd7056812c38e90579b1ec7f112374f2c1e5f753a53754676f05e6bd",
    challenge: "HMvRqbvvwHVfUYfeBc8y1Nv8ZWEVlkylIWeu7bCulDo",
    table: autoTable,
  }

  it("signs the choice", async () => {
    stubPasskey(async () => new FakeCredential())
    const calls = stubGate(json(200, autoPrepared), json(200, { saved: true }))
    const draft = withApproval(
      draftFromView(accessView),
      "propose_things_todo",
      "auto"
    )
    const table = tableFromDraft(accessView, draft)
    expect(await signAssistantAccess(table)).toEqual({ status: "saved" })
    expect(calls.map((call) => call.body)).toMatchObject([
      autoTable,
      { table: autoTable },
    ])
  })

  it("reads back what the gate stored, as no change to sign", () => {
    const view = {
      ...accessView,
      tools: accessView.tools.map((tool) =>
        tool.name === "propose_things_todo"
          ? { ...tool, approval: "auto" as const }
          : tool
      ),
    }
    const draft = draftFromView(view)
    expect(draft.tools["propose_things_todo"]?.approval).toBe("auto")
    expect(draftChanged(view, draft)).toBe(false)
    expect(tableFromDraft(view, draft)).toEqual(autoTable)
  })
})

describe("the email rules", () => {
  const emailEntry = (table: ReturnType<typeof tableFromDraft>) =>
    table.tools.find((entry) => entry.name === "propose_email")

  it("are signed with the tool when it is turned on for the first time", () => {
    const draft = withToggle(
      emailView,
      draftFromView(emailView),
      "propose_email",
      true
    )
    const table = tableFromDraft(emailView, draft)
    expect(emailEntry(table)).toEqual({
      name: "propose_email",
      enabled: true,
      approval: "rules",
    })
    expect(table.email).toEqual(suggestedEmailRules)
    expect(draftChanged(emailView, draft)).toBe(true)
  })

  it("leave nothing to sign when the tool is turned on and off again", () => {
    const on = withToggle(
      emailView,
      draftFromView(emailView),
      "propose_email",
      true
    )
    const off = withToggle(emailView, on, "propose_email", false)
    expect(draftChanged(emailView, off)).toBe(false)
    expect(tableFromDraft(emailView, off)).not.toHaveProperty("email")
  })

  it("are left out while each email asks and none were signed", () => {
    const draft = withApproval(
      draftFromView(emailView),
      "propose_email",
      "each"
    )
    expect(tableFromDraft(emailView, draft)).not.toHaveProperty("email")
  })

  it("leave another tool's approval mode alone", () => {
    const draft = withToggle(
      emailView,
      draftFromView(emailView),
      "propose_things_todo",
      false
    )
    expect(draft.tools["propose_things_todo"]).toEqual({
      enabled: false,
      approval: "each",
    })
  })

  it("stay as signed when the tool is turned off, and keep its mode", () => {
    const signed = draftFromView(signedEmailView)
    expect(draftChanged(signedEmailView, signed)).toBe(false)
    const table = tableFromDraft(
      signedEmailView,
      withToggle(signedEmailView, signed, "propose_email", false)
    )
    expect(table.email).toEqual(signedEmailRules)
    expect(emailEntry(table)).toEqual({
      name: "propose_email",
      enabled: false,
      approval: "rules",
    })
  })

  it("stay as signed when edits to them are no longer on screen", () => {
    const signed = draftFromView(signedEmailView)
    const edited = {
      ...signed,
      emailRules: { ...signed.emailRules!, business: "any" as const },
    }
    expect(tableFromDraft(signedEmailView, edited).email?.business).toBe("any")
    const asking = withApproval(edited, "propose_email", "each")
    expect(tableFromDraft(signedEmailView, asking).email).toEqual(
      signedEmailRules
    )
  })

  it.each([
    ["the daily number", { perDay: "6" }],
    ["the business rule", { business: "known_address" as const }],
    ["the switch", { holdSensitive: true }],
    ["a list", { ask: "" }],
  ])("count %s as a change to sign", (_name, edit) => {
    const signed = draftFromView(signedEmailView)
    expect(
      draftChanged(signedEmailView, {
        ...signed,
        emailRules: { ...signed.emailRules!, ...edit },
      })
    ).toBe(true)
  })
})

describe("checkAccessPrepared", () => {
  it("accepts exactly the proposed table", async () => {
    expect(await checkAccessPrepared(accessPrepared, accessTable)).toBe(true)
  })

  it("refuses a table other than the one proposed", async () => {
    expect(
      await checkAccessPrepared(accessPrepared, {
        tools: [{ name: "messages_read", enabled: true }],
      })
    ).toBe(false)
  })

  it("refuses a hash or a challenge that is not over the table", async () => {
    expect(
      await checkAccessPrepared(
        { ...accessPrepared, payloadHash: "0".repeat(64) },
        accessTable
      )
    ).toBe(false)
    expect(
      await checkAccessPrepared(
        { ...accessPrepared, challenge: "A".repeat(43) },
        accessTable
      )
    ).toBe(false)
  })
})

describe("signAssistantAccess", () => {
  it("prepares the table, signs it and sends it with the authorization", async () => {
    const get = stubPasskey(async () => new FakeCredential())
    const calls = stubGate(
      json(200, accessPrepared),
      json(200, { saved: true })
    )
    expect(await signAssistantAccess(accessTable)).toEqual({ status: "saved" })
    expect(get).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([
      { url: "/api/gate/assistant/access/prepare", body: accessTable },
      {
        url: "/api/gate/assistant/access/complete",
        body: {
          table: accessTable,
          authorization: {
            id: "ctl-9",
            nonce: "N".repeat(43),
            assertion: FAKE_ASSERTION,
          },
        },
      },
    ])
  })

  it("signs nothing when the gate prepared another table", async () => {
    const get = stubPasskey(async () => new FakeCredential())
    const calls = stubGate(
      json(200, {
        ...accessPrepared,
        table: { tools: [{ name: "messages_read", enabled: true }] },
      })
    )
    expect(await signAssistantAccess(accessTable)).toEqual({
      status: "mismatch",
    })
    expect(get).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  it("is cancelled when the passkey prompt fails, and passes on a refusal", async () => {
    stubPasskey(async () => {
      throw new DOMException("cancelled", "NotAllowedError")
    })
    stubGate(json(200, accessPrepared))
    expect(await signAssistantAccess(accessTable)).toEqual({
      status: "cancelled",
    })
    stubGate(json(400, { code: "invalid_request", message: "no such tool" }))
    expect(await signAssistantAccess(accessTable)).toEqual({
      status: "refused",
      message: "No such tool.",
    })
  })
})

describe("signing email rules", () => {
  const table = { tools: [], email: suggestedEmailRules }

  it("sends nothing to the gate while an entry is no address or domain", async () => {
    const calls = stubGate(json(200, {}))
    expect(
      await signAssistantAccess({
        ...table,
        email: { ...suggestedEmailRules, ask: ["jane doe"] },
      })
    ).toEqual({
      status: "refused",
      message: 'Always ask: "jane doe" is not an email address or a domain.',
    })
    expect(calls).toEqual([])
  })

  it("shows the gate's reason for refusing a personal domain", async () => {
    stubGate(
      json(400, {
        code: "invalid_request",
        message:
          "invalid assistant access: allow cannot hold gmail.com: anyone can have an address there, so list the address",
      })
    )
    expect(
      await signAssistantAccess({
        ...table,
        email: { ...suggestedEmailRules, allow: ["gmail.com"] },
      })
    ).toEqual({
      status: "refused",
      message:
        "Always OK cannot hold gmail.com: anyone can have an address there, so list the address.",
    })
  })
})

describe("loadAssistantAccess", () => {
  it.each([
    [json(200, accessView), { status: "ready", view: accessView }],
    [json(401, {}), { status: "expired" }],
    [json(200, { verified: "yes" }), { status: "error" }],
  ])("maps the gate's answer", async (response, want) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response)
    )
    expect(await loadAssistantAccess()).toEqual(want)
  })

  it("is unreachable when the gate does not answer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("network")
      })
    )
    expect(await loadAssistantAccess()).toEqual({ status: "unreachable" })
  })
})
