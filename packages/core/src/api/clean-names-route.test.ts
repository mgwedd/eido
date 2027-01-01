import { generateKeyPairSync, sign } from "node:crypto"
import { describe, expect, it } from "vitest"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import { ROLE_COOKIE, createAdmission } from "./caller-role"
import { createApiHandler } from "./handler"
import type { ApiDeps } from "./handler"

const FOUND = {
  names: [{ type: "Person" as const, value: "Dana" }],
  complete: true,
}

function harness(extra: Partial<ApiDeps> = {}) {
  const asked: string[] = []
  const logs: unknown[] = []
  const handle = createApiHandler({
    profile: createProfileStore(openIndex(":memory:"), {
      audit: () => Promise.resolve(),
    }),
    allowedHosts: ["core.test"],
    cleanNames: (text) => {
      asked.push(text)
      return Promise.resolve(FOUND)
    },
    log: (...args) => {
      logs.push(args)
    },
    ...extra,
  })
  const send = (body: unknown, init: RequestInit = {}) =>
    handle(
      new Request("http://core.test/clean/names", {
        method: "POST",
        body: JSON.stringify(body),
        ...init,
        headers: { "content-type": "application/json", ...init.headers },
      })
    )
  return { asked, logs, send }
}

describe("POST /clean/names", () => {
  it("answers with the names and logs nothing", async () => {
    const { asked, logs, send } = harness()
    const reply = await send({ text: "Ask Dana" })
    expect(reply.status).toBe(200)
    expect(reply.headers.get("cache-control")).toBe("no-store")
    expect(await reply.json()).toEqual(FOUND)
    expect(asked).toEqual(["Ask Dana"])
    expect(logs).toEqual([])
  })

  it("takes the longest text in any script, and no longer", async () => {
    const { send } = harness()
    expect((await send({ text: "名".repeat(40_000) })).status).toBe(200)
    expect((await send({ text: "a".repeat(40_001) })).status).toBe(422)
    expect((await send({ text: "a".repeat(300_000) })).status).toBe(413)
  })

  it("refuses another method, an empty text, and a core without it", async () => {
    const { send } = harness()
    expect((await send(undefined, { method: "GET" })).status).toBe(405)
    expect((await send({ text: "" })).status).toBe(422)
    const without = harness({ cleanNames: undefined })
    expect((await without.send({ text: "a" })).status).toBe(404)
  })

  it("is the owner's alone: the assistant role is refused", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const cookie = (permissions: string[]) => {
      const payload = Buffer.from(
        JSON.stringify({
          sub: "someone",
          role: "assistant",
          permissions,
          exp: 4_000_000_000,
        })
      ).toString("base64url")
      const signature = sign(null, Buffer.from(payload), privateKey)
      return `${ROLE_COOKIE}=${payload}.${signature.toString("base64url")}`
    }
    const { send, asked } = harness({
      admit: createAdmission({ rolePublicKey: publicKey }),
    })
    const as = (permissions: string[]) =>
      send({ text: "Ask Dana" }, { headers: { cookie: cookie(permissions) } })
    expect((await as(["ask:query", "draft:create"])).status).toBe(403)
    expect(asked).toEqual([])
    expect((await as(["approval:decide"])).status).toBe(200)
  })
})
