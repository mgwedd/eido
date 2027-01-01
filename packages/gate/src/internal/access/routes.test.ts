import {
  ACCESS_AREAS,
  ACCESS_PARTIES,
  accessOffers,
  decide,
  takeOffers,
  validateGateAccessDrops,
  validateGateAccessPrepared,
  validateGateAccessView,
  validateGateApiError,
} from "@eido/schemas"
import type {
  AccessArea,
  GateAccessRules,
  GateAccessView,
  GateControlNarrow,
  GatePassSettings,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { reject } from "../approvals"
import { payloadHash } from "../canonical"
import type { Reply } from "../http"
import { pinManifest, prepareManifestPin } from "../connectors"
import { intentHistory, intentStatus, propose } from "../intents"
import { messagesAllowlist } from "../messages/allowlist"
import { ownerTable } from "../owner-table"
import type { OwnerTable } from "../owner-table"
import { passTokenKey } from "../pass/reader"
import { passSettings } from "../pass/settings"
import { phoneHandler } from "../phone-routes"
import type { PhoneState } from "../phone-routes"
import { loadPolicy } from "../policy"
import { saveLinks, storedLinks } from "../proton-drive/links"
import { driveSettings } from "../proton-drive/settings"
import { SESSION_COOKIE, startSession } from "../sessions"
import { settingsTools } from "../settings-tools"
import { manifest, sample, THINGS_OPS, WEBAUTHN } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import type { Vault } from "../vault/vault"
import { guardedGate } from "./guarded.test-support"
import { OLD_ASSISTANT_ACCESS } from "./old-settings"
import type { GuardedGate } from "./guarded.test-support"

// The routes as the phone reaches them, with a session and no passkey unless a test signs.

const HOST = "gate.example.invalid"
const NOW = new Date("2026-12-20T09:00:00.000Z")

let gate: GuardedGate
let cookie: string
let extra: Partial<PhoneState>
let clock: () => Date
beforeEach(() => {
  gate = guardedGate()
  extra = {}
  clock = () => NOW
  const { token } = startSession(gate.db, gate.credentialId, NOW)
  cookie = `${SESSION_COOKIE}=${token}`
})
afterEach(() => {
  gate.cleanup()
})

async function call(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  headers: { cookie?: string } = { cookie }
): Promise<Reply> {
  const { policy } = loadPolicy(gate.db, {
    dataDir: "/nonexistent",
    ownerAddresses: [],
    allowedRoots: [],
  })
  const handler = phoneHandler({
    gate: () => ({ db: gate.db, policy, webAuthn: WEBAUTHN, ...extra }),
    allowedHosts: [HOST],
    basePath: "",
    now: clock,
  })
  return handler({
    method,
    path,
    query: new URLSearchParams(),
    headers: { host: HOST, contentType: "application/json", ...headers },
    body: () => Promise.resolve({ ok: true, text: JSON.stringify(body ?? {}) }),
  })
}

function viewOf(reply: Reply): GateAccessView {
  expect(reply.status).toBe(200)
  const checked = validateGateAccessView(reply.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}
const view = async () => viewOf(await call("GET", "/access"))

function refused(reply: Reply): [number, string] {
  const checked = validateGateApiError(reply.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return [reply.status, checked.value.code]
}

const email = (see: number, act: 0 | 1 | 2 = 0): GateAccessRules => ({
  edition: 1,
  dial: 0,
  groups: [],
  lines: [{ party: "claude", thing: "area:email", see, hide: [], act }],
})

/** Prepares and signs, as the app does. */
async function sign(rules: GateAccessRules, replaces: string): Promise<Reply> {
  const reply = await call("POST", "/access/prepare", { rules, replaces })
  const prepared = validateGateAccessPrepared(reply.body)
  if (!prepared.ok) throw new Error(JSON.stringify(reply.body))
  return call("POST", "/access/complete", {
    value: prepared.value.value,
    authorization: gate.sign(prepared.value),
  })
}

describe("the access routes", () => {
  it.each([
    ["GET", "/access"],
    ["POST", "/access/prepare"],
    ["POST", "/access/prepare/tools"],
    ["POST", "/access/complete"],
    ["POST", "/access/close"],
    ["POST", "/access/close/drops"],
    ["POST", "/access/suggestions/decline"],
    ["POST", "/control/narrow"],
  ] as const)("%s %s needs a session", async (method, path) => {
    expect(refused(await call(method, path, {}, {}))).toEqual([
      401,
      "unauthenticated",
    ])
  })

  it("show the rules the earlier settings amount to until the owner saves some", async () => {
    const first = await view()
    expect(first).toMatchObject({ verified: true, chosen: false })
    expect(first.rules.dial).toBe(0)
    const saved = viewOf(await sign(email(80, 1), first.hash))
    expect(saved).toMatchObject({ chosen: true, rules: email(80, 1) })
    expect(await view()).toEqual(saved)
  })

  it("say so when the rules do not verify, and let the owner sign new ones", async () => {
    viewOf(await sign(email(80), (await view()).hash))
    gate.db.exec("UPDATE approved_access_rules SET payload_json = '{}'")
    const broken = await view()
    expect(broken).toMatchObject({ verified: false, suggestions: [] })
    expect(broken.rules.lines.every((line) => line.party === "eido")).toBe(true)
    expect(
      refused(
        await call("POST", "/access/close", {
          rules: email(0),
          replaces: broken.hash,
        })
      )
    ).toEqual([503, "unavailable"])
    expect(viewOf(await sign(email(5), broken.hash))).toMatchObject({
      verified: true,
      rules: email(5),
    })
  })
})

describe("invariant: a session without the passkey opens nothing", () => {
  it("is refused by every route that takes rules, and the rules stay", async () => {
    const saved = viewOf(await sign(email(25), (await view()).hash))
    const wider = { rules: email(26), replaces: saved.hash }
    expect(refused(await call("POST", "/access/close", wider))).toEqual([
      409,
      "opens_access",
    ])
    const prepared = await call("POST", "/access/prepare", wider)
    const body = validateGateAccessPrepared(prepared.body)
    if (!body.ok) throw new Error("not prepared")
    const signed = gate.sign(body.value)
    const forged = {
      ...signed,
      assertion: {
        ...signed.assertion,
        signature: Buffer.alloc(70, 1).toString("base64url"),
      },
    }
    expect(
      refused(
        await call("POST", "/access/complete", {
          value: wider,
          authorization: forged,
        })
      )
    ).toEqual([409, "already_decided"])
    expect(
      refused(
        await call("POST", "/access/complete", {
          value: { ...wider, rules: email(100, 2) },
          authorization: signed,
        })
      )
    ).toEqual([409, "already_decided"])
    expect(await view()).toEqual(saved)
  })

  it("cannot use a signature twice", async () => {
    const first = await view()
    const value = { rules: email(80), replaces: first.hash }
    const prepared = validateGateAccessPrepared(
      (await call("POST", "/access/prepare", value)).body
    )
    if (!prepared.ok) throw new Error("not prepared")
    const completion = { value, authorization: gate.sign(prepared.value) }
    const opened = viewOf(await call("POST", "/access/complete", completion))
    viewOf(
      await call("POST", "/access/close", {
        rules: email(0),
        replaces: opened.hash,
      })
    )
    expect(refused(await call("POST", "/access/complete", completion))).toEqual(
      [409, "already_decided"]
    )
    expect((await view()).rules).toEqual(email(0))
  })
})

describe("closing over the routes", () => {
  it("takes the session alone, and answers with what is left", async () => {
    const saved = viewOf(await sign(email(80, 1), (await view()).hash))
    const closed = viewOf(
      await call("POST", "/access/close", {
        rules: email(25),
        replaces: saved.hash,
      })
    )
    expect(closed).toMatchObject({ chosen: true, rules: email(25) })
    expect(closed.hash).not.toBe(saved.hash)
  })

  it.each(["/access/close", "/access/prepare"])(
    "%s refuses a change made from rules that were replaced since",
    async (path) => {
      const first = await view()
      viewOf(await sign(email(80), first.hash))
      expect(
        refused(
          await call("POST", path, { rules: email(0), replaces: first.hash })
        )
      ).toEqual([409, "stale"])
    }
  )

  it("refuses to store a signature whose rules were closed while the owner signed", async () => {
    const saved = viewOf(await sign(email(80), (await view()).hash))
    const value = { rules: email(100), replaces: saved.hash }
    const prepared = validateGateAccessPrepared(
      (await call("POST", "/access/prepare", value)).body
    )
    if (!prepared.ok) throw new Error("not prepared")
    viewOf(
      await call("POST", "/access/close", {
        rules: email(0),
        replaces: saved.hash,
      })
    )
    expect(
      refused(
        await call("POST", "/access/complete", {
          value,
          authorization: gate.sign(prepared.value),
        })
      )
    ).toEqual([409, "stale"])
    expect((await view()).rules).toEqual(email(0))
  })

  it.each([
    ["/access/prepare", {}],
    ["/access/prepare/tools", {}],
    ["/access/complete", {}],
    ["/access/close", {}],
    ["/access/close/drops", {}],
    ["/access/suggestions/decline", { id: "x" }],
    ["/control/narrow", { target: "access-rules", value: {} }],
  ])("%s refuses a body it cannot read", async (path, body) => {
    expect(refused(await call("POST", path, body))).toEqual([
      400,
      "invalid_request",
    ])
  })
})

/** Pins Things, so that a change to a to-do has somewhere to go, and proposes one. */
function proposesCancel(): (id: string) => string {
  const things = manifest("things", THINGS_OPS)
  pinManifest(gate.db, things, "owner", {
    config: WEBAUTHN,
    request: gate.sign(prepareManifestPin(gate.db, things)),
  })
  const { policy } = loadPolicy(gate.db, {
    dataDir: "/nonexistent",
    ownerAddresses: [],
    allowedRoots: [],
  })
  return (id) => {
    const result = propose(gate.db, policy, {
      intent: sample("things.cancel_todo", { id }),
      origin: "reactive",
      party: "claude",
    })
    if (!result.ok) throw new Error(result.code)
    return result.intentId
  }
}

describe("the newest defaults", () => {
  const parties = ACCESS_PARTIES.map(({ id }) => id)
  const at = (rules: GateAccessRules, area: AccessArea) => {
    const { see, act } = decide([rules], { area, groups: [] }, "claude")
    return { see, act }
  }

  it("are offered until the owner answers, and open only what was picked and signed", async () => {
    const first = await view()
    expect(first.review).toBe(true)
    const offers = accessOffers(first.rules, first.chosen, parties)
    expect(offers.map(({ id }) => id)).toContain("claude email")
    const taken = takeOffers(
      first.rules,
      first.chosen,
      parties,
      new Set(["claude email"])
    )
    // A session alone cannot take them up.
    expect(
      refused(
        await call("POST", "/access/close", {
          rules: taken,
          replaces: first.hash,
        })
      )
    ).toEqual([409, "opens_access"])
    const saved = viewOf(await sign(taken, first.hash))
    expect(saved).toMatchObject({ chosen: true, review: false, rules: taken })
    expect(at(saved.rules, "email")).toEqual({ see: 45, act: 1 })
    expect(at(saved.rules, "docs")).toEqual({ see: 0, act: 0 })
    expect(at(saved.rules, "todos")).toEqual(at(first.rules, "todos"))
  })

  it("wait for nobody until an assistant is linked or the owner chose", async () => {
    expect(await view()).toMatchObject({ review: true, nobody: true })
    extra = { assistantSurfaces: [] }
    expect(await view()).not.toHaveProperty("nobody")
    extra = {}
    gate.open(email(20))
    expect(await view()).not.toHaveProperty("nobody")
  })

  it("are answered by taking nothing, which opens nothing and needs no passkey", async () => {
    const first = await view()
    const nothing = takeOffers(first.rules, first.chosen, parties, new Set())
    const kept = viewOf(
      await call("POST", "/access/close", {
        rules: nothing,
        replaces: first.hash,
      })
    )
    expect(kept).toMatchObject({ chosen: true, review: false })
    for (const area of ACCESS_AREAS)
      expect(at(kept.rules, area), area).toEqual(at(first.rules, area))
  })

  it("leave what ran from earlier settings on the screen until it ends", async () => {
    gate.set(ownerTable(OLD_ASSISTANT_ACCESS), {
      tools: [
        { name: "propose_things_todo", enabled: true, approval: "each" },
        { name: "propose_things_update", enabled: true, approval: "auto" },
      ],
    })
    const carried = [{ kind: "things.update_todo", act: 2 }]
    const first = await view()
    expect(first).toMatchObject({ chosen: false, carried })
    const kept = viewOf(
      await call("POST", "/access/close", {
        rules: takeOffers(first.rules, first.chosen, parties, new Set()),
        replaces: first.hash,
      })
    )
    expect(kept).toMatchObject({ chosen: true, carried })
    const lowered = viewOf(
      await call("POST", "/access/close", {
        rules: {
          ...kept.rules,
          lines: kept.rules.lines.map((line) =>
            line.party === "claude" && line.thing === "area:todos"
              ? { ...line, act: 0 }
              : line
          ),
        },
        replaces: kept.hash,
      })
    )
    expect(lowered.carried).toBeUndefined()
  })

  it("stay on offer when the owner only closes something first", async () => {
    const first = await view()
    const closed = viewOf(
      await call("POST", "/access/close", {
        rules: {
          ...first.rules,
          lines: first.rules.lines.map((line) =>
            line.thing === "area:calendar" ? { ...line, act: 0 } : line
          ),
        },
        replaces: first.hash,
      })
    )
    expect(closed).toMatchObject({ chosen: false, review: true })
  })
})

describe("what waits when the rules change", () => {
  it.each(["close", "sign"] as const)(
    "is let go at once by a %s that lets its proposer only look",
    async (how) => {
      const waiting = proposesCancel()("one")
      const first = await view()
      const rules = email(0)
      viewOf(
        how === "sign"
          ? await sign(rules, first.hash)
          : await call("POST", "/access/close", { rules, replaces: first.hash })
      )
      expect(intentStatus(gate.db, waiting)?.state).toBe("rejected")
      expect(intentHistory(gate.db, waiting).at(-1)?.reason).toBe("closed")
    }
  )

  it("lets the others go when one that waits was altered to no JSON", async () => {
    const propose = proposesCancel()
    const [altered, waiting] = [propose("one"), propose("two")]
    gate.db
      .prepare("UPDATE intents SET payload_json = 'not json' WHERE id = ?")
      .run(altered)
    const first = await view()
    expect(first.waiting).toMatchObject([{ area: "todos", count: 1 }])
    viewOf(
      await call("POST", "/access/close", {
        rules: email(0),
        replaces: first.hash,
      })
    )
    expect(intentStatus(gate.db, waiting)?.state).toBe("rejected")
  })
})

describe("what the screen says beside the rules", () => {
  /** The rules with the assistant's to-do line at another act. */
  const todosAt = (rules: GateAccessRules, act: 0 | 1): GateAccessRules => ({
    ...rules,
    lines: rules.lines.map((line) =>
      line.party === "claude" && line.thing === "area:todos"
        ? { ...line, act }
        : line
    ),
  })
  const close = (rules: GateAccessRules, replaces: string) =>
    call("POST", "/access/close", { rules, replaces })

  it("names what waits, by who asked and where, and which of it a closing would drop", async () => {
    const waiting = proposesCancel()
    waiting("one")
    waiting("two")
    const first = await view()
    const all = [{ party: "claude", area: "todos", count: 2 }]
    expect(first.waiting).toEqual(all)
    const drops = async (rules: GateAccessRules, replaces = first.hash) => {
      const reply = await call("POST", "/access/close/drops", {
        rules,
        replaces,
      })
      if (reply.status !== 200) return refused(reply)
      const checked = validateGateAccessDrops(reply.body)
      if (!checked.ok) throw new Error(checked.errors.join("; "))
      return checked.value.drops
    }
    expect(await drops(todosAt(first.rules, 0))).toEqual(all)
    expect(await drops(first.rules)).toEqual([])
    expect(
      await drops({
        ...first.rules,
        lines: [
          ...first.rules.lines,
          { party: "claude", thing: "item:todos:one", act: 0 },
        ],
      })
    ).toEqual([{ party: "claude", area: "todos", count: 1 }])
    // Asking changes nothing, and is refused for what closing would refuse, without a row.
    const rows = () =>
      gate.db
        .prepare("SELECT action FROM audit_log ORDER BY seq")
        .all()
        .map(({ action }) => action)
    const before = rows()
    expect(await drops(email(100, 2))).toEqual([409, "opens_access"])
    expect(await drops(first.rules, "0".repeat(64))).toEqual([409, "stale"])
    expect(new Set(rows().slice(before.length))).toEqual(
      new Set(["policy.loaded"])
    )
    expect(await view()).toEqual(first)

    const closed = viewOf(await close(todosAt(first.rules, 0), first.hash))
    expect(closed.waiting).toEqual([])
  })

  it("changes who a group is only with a signature, also while no rule names it", async () => {
    const rowan = {
      id: "rowan",
      kind: "person" as const,
      name: "Rowan Hale",
      match: ["rowan@example.org"],
      about: "",
      areas: [],
    }
    const first = await view()
    const known = { ...first.rules, groups: [rowan] }
    const now = viewOf(await sign(known, first.hash))
    for (const change of [
      { match: [...rowan.match, "other@example.net"] },
      { name: "Someone else" },
    ])
      expect(
        refused(
          await close({ ...known, groups: [{ ...rowan, ...change }] }, now.hash)
        )
      ).toEqual([409, "opens_access"])
    expect((await view()).rules).toEqual(known)

    // Taken out and put in again with a tap, it is still held to what was signed.
    const gone = viewOf(await close({ ...known, groups: [] }, now.hash))
    expect(
      refused(
        await close(
          {
            ...known,
            groups: [{ ...rowan, id: "again", match: ["other@example.net"] }],
          },
          gone.hash
        )
      )
    ).toEqual([409, "opens_access"])
  })

  it("keeps the rules from before a closing, to start a draft from", async () => {
    const first = await view()
    expect(first.signed).toBeUndefined()
    const closed = viewOf(await close(todosAt(first.rules, 0), first.hash))
    expect(closed.signed).toEqual(first.rules)
    const further = viewOf(
      await close({ ...closed.rules, lines: [] }, closed.hash)
    )
    expect(further.signed).toEqual(first.rules)
    const signed = viewOf(await sign(first.rules, further.hash))
    expect(signed.rules).toEqual(first.rules)
    expect(signed.signed).toBeUndefined()
    // It would open what was closed, so a session alone cannot put it back.
    expect(
      refused(await close({ ...first.rules, dial: 5 }, signed.hash))
    ).toEqual([409, "opens_access"])
  })

  it("says what the update stopped, until the owner opens enough for it", async () => {
    expect((await view()).stopped).toBeUndefined()
    gate.set(ownerTable(OLD_ASSISTANT_ACCESS), {
      tools: [
        { name: "reply_tracking", enabled: true },
        { name: "ask_local", enabled: true },
        { name: "things_list", enabled: false },
      ],
    })
    const first = await view()
    expect(first.stopped).toEqual(["replies", "questions"])
    const counted = viewOf(await sign(email(0), first.hash))
    expect(counted.stopped).toEqual(["replies", "questions"])
    const some = viewOf(await sign(email(20), counted.hash))
    expect(some.stopped).toEqual(["questions"])
    const enough = viewOf(await sign(email(45), some.hash))
    expect(enough.stopped).toBeUndefined()
  })

  it("names the tools the owner had switched off, which come back with a signature", async () => {
    gate.set(ownerTable(OLD_ASSISTANT_ACCESS), {
      tools: [
        { name: "calendar_events", enabled: false },
        { name: "reply_tracking", enabled: false },
        { name: "things_list", enabled: true },
      ],
    })
    const first = await view()
    expect(first.off).toEqual(["calendar_events", "reply_tracking"])
    expect(first.stopped).toBeUndefined()
    const told = (rules: GateAccessRules, replaces = first.hash) =>
      call("POST", "/access/prepare/tools", { rules, replaces })
    expect(await told(email(20))).toMatchObject({
      status: 200,
      body: { tools: ["reply_tracking"] },
    })
    // Asking changes nothing, and is refused for what a signature would be refused.
    expect(await view()).toEqual(first)
    expect(refused(await told(email(20), "0".repeat(64)))).toEqual([
      409,
      "stale",
    ])
    const signed = viewOf(await sign(email(20), first.hash))
    expect(signed.off).toBeUndefined()
    expect(await told(email(45), signed.hash)).toMatchObject({
      body: { tools: [] },
    })
  })
})

describe("POST /access/suggestions/decline", () => {
  it("ends a suggestion that the owner was shown", async () => {
    const waiting = proposesCancel()
    for (const id of ["one", "two", "three", "four"])
      reject(gate.db, waiting(id))
    // The answers above carry the real time, so the routes have to as well.
    clock = () => new Date()
    const { token } = startSession(gate.db, gate.credentialId, clock())
    cookie = `${SESSION_COOKIE}=${token}`
    const { suggestions } = await view()
    expect(suggestions).toMatchObject([
      { suggests: "tighten", kind: "things.cancel_todo", answers: 4 },
    ])
    const after = viewOf(
      await call("POST", "/access/suggestions/decline", {
        id: suggestions[0]?.id,
      })
    )
    expect(after.suggestions).toEqual([])
    expect((await view()).suggestions).toEqual([])
  })

  it("is not found for a suggestion eido does not offer", async () => {
    expect(
      refused(
        await call("POST", "/access/suggestions/decline", {
          id: "a".repeat(64),
        })
      )
    ).toEqual([404, "not_found"])
  })
})

describe("POST /control/narrow", () => {
  const narrow = (change: GateControlNarrow) =>
    call("POST", "/control/narrow", change)

  it("takes a conversation off, and refuses to put it back", async () => {
    gate.set(messagesAllowlist, { conversations: ["chat-a", "chat-b"] })
    const less: GateControlNarrow = {
      target: "messages-conversations",
      value: { conversations: ["chat-a"] },
    }
    expect(await narrow(less)).toMatchObject({ status: 200, body: less })
    expect(messagesAllowlist.approved(gate.db)).toEqual(less.value)
    expect(
      refused(
        await narrow({
          target: "messages-conversations",
          value: { conversations: ["chat-a", "chat-b"] },
        })
      )
    ).toEqual([409, "opens_access"])
  })

  /** What a change sent from the setting in force names as what it replaces. */
  const hashOf = <T>(table: OwnerTable<T>) =>
    payloadHash(table.approved(gate.db))

  it.each<[string, () => GateControlNarrow]>([
    ["file-roots", () => ({ target: "file-roots", value: { roots: [] } })],
    [
      "settings-tools",
      () => ({
        target: "settings-tools",
        value: { tools: [] },
        replaces: hashOf(settingsTools),
      }),
    ],
    [
      "proton-drive",
      () => ({
        target: "proton-drive",
        value: { folders: [] },
        replaces: hashOf(driveSettings),
      }),
    ],
    [
      "proton-pass",
      () => ({
        target: "proton-pass",
        value: { token: "remove", keys: [] },
        replaces: hashOf(passSettings),
      }),
    ],
  ])("answers for %s", async (_target, make) => {
    const change = make()
    expect(await narrow(change)).toMatchObject({ status: 200, body: change })
  })

  it("refuses less than was in force once something else is, and changes nothing", async () => {
    const [a, b, c] = ["one", "two", "three"].map((id) => ({
      id,
      name: id,
      token: `TOKEN${id}`,
    }))
    if (a === undefined || b === undefined || c === undefined)
      throw new Error("expected three folders")
    gate.set(driveSettings, { folders: [a, b] })
    // Seen with two folders, where taking one away left one. A third came since.
    const change: GateControlNarrow = {
      target: "proton-drive",
      value: { folders: [a] },
      replaces: hashOf(driveSettings),
    }
    gate.set(driveSettings, { folders: [a, b, c] })
    expect(refused(await narrow(change))).toEqual([409, "stale"])
    expect(driveSettings.approved(gate.db)).toEqual({ folders: [a, b, c] })
  })

  it("answers the same again for a change that is in force already", async () => {
    const folder = { id: "one", name: "One", token: "TOKENone" }
    gate.set(driveSettings, { folders: [folder] })
    const change: GateControlNarrow = {
      target: "proton-drive",
      value: { folders: [] },
      replaces: hashOf(driveSettings),
    }
    expect((await narrow(change)).status).toBe(200)
    expect(await narrow(change)).toMatchObject({ status: 200, body: change })
  })

  it("forgets the link of a Drive folder that went, and keeps the other", async () => {
    const vault = new InMemoryVault()
    const link = (token: string) => ({ token, key: `key-${token}` })
    await saveLinks(vault, { one: link("TOKENone"), two: link("TOKENtwo") })
    let closed = 0
    extra = {
      vault,
      drive: {
        list: () => Promise.reject(new Error("not asked")),
        read: () => Promise.reject(new Error("not asked")),
        close: () => {
          closed++
        },
      },
    }
    const folder = (id: string) => ({ id, name: id, token: `TOKEN${id}` })
    gate.set(driveSettings, { folders: [folder("one"), folder("two")] })
    expect(
      (
        await narrow({
          target: "proton-drive",
          value: { folders: [folder("two")] },
          replaces: hashOf(driveSettings),
        })
      ).status
    ).toBe(200)
    expect(await storedLinks(vault)).toEqual({ two: link("TOKENtwo") })
    expect(closed).toBe(1)
  })

  const manager = () => {
    const forgotten: string[] = []
    const reader = (name: string) => ({
      read: () => Promise.reject(new Error("not asked")),
      items: () => Promise.reject(new Error("not asked")),
      forget: () => {
        forgotten.push(name)
        return Promise.resolve()
      },
    })
    const vault = new InMemoryVault()
    extra = {
      vault,
      pass: {
        proton_pass: reader("proton_pass"),
        onepassword: reader("onepassword"),
        bitwarden: reader("bitwarden"),
      },
    }
    return { vault, forgotten }
  }

  it("deletes a password manager's token and its session when the owner takes it away", async () => {
    const { vault, forgotten } = manager()
    await vault.set(passTokenKey("proton_pass"), "synthetic")
    gate.set(passSettings, { token: "set", keys: [] })
    await narrow({
      target: "proton-pass",
      value: { token: "remove", keys: [] },
      replaces: hashOf(passSettings),
    })
    expect(await vault.get(passTokenKey("proton_pass"))).toBeUndefined()
    expect(forgotten).toContain("proton_pass")
  })

  it.each([
    { manager: "bitwarden", token: "keep", keys: [] },
    { manager: "bitwarden", token: "remove", keys: [] },
    { token: "keep", keys: [] },
  ] as const)(
    "invariant: another password manager opens access, so $manager is refused",
    async (value) => {
      const { vault, forgotten } = manager()
      await vault.set(passTokenKey("onepassword"), "synthetic")
      const before: GatePassSettings = {
        manager: "onepassword",
        token: "set",
        keys: [],
      }
      gate.set(passSettings, before)
      expect(
        refused(
          await narrow({
            target: "proton-pass",
            value: { ...value, keys: [] },
            replaces: hashOf(passSettings),
          })
        )
      ).toEqual([409, "opens_access"])
      expect(passSettings.approved(gate.db)).toEqual(before)
      expect(await vault.get(passTokenKey("onepassword"))).toBe("synthetic")
      expect(forgotten).toEqual([])
    }
  )

  it("stays closed when the vault does not answer, and says that it did not", async () => {
    const locked: Vault = {
      get: () => Promise.reject(new Error("locked")),
      set: () => Promise.reject(new Error("locked")),
      delete: () => Promise.reject(new Error("locked")),
    }
    extra = { vault: locked }
    gate.set(driveSettings, {
      folders: [{ id: "one", name: "One", token: "TOKENone" }],
    })
    expect(
      refused(
        await narrow({
          target: "proton-drive",
          value: { folders: [] },
          replaces: hashOf(driveSettings),
        })
      )
    ).toEqual([503, "unavailable"])
    expect(driveSettings.approved(gate.db)).toEqual({ folders: [] })
  })
})
