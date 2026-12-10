import { generateKeyPairSync, verify as verifyBytes } from "node:crypto"
import type { KeyObject } from "node:crypto"
import { connect as http2Connect, createServer } from "node:http2"
import type { Http2Server, ServerHttp2Session } from "node:http2"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import {
  apnsPayload,
  createApnsSender,
  isApnsKey,
  providerToken,
} from "./push-apns"
import type { ApnsSender } from "./push-apns"

type Seen = {
  headers: Record<string, string | string[] | undefined>
  body: string
}
type Answer = { status: number; body?: string } | "hang"

/** A cleartext HTTP/2 server standing in for APNs: records each request, answers as told. */
async function fakeApns(answer: (seen: Seen, count: number) => Answer) {
  const requests: Seen[] = []
  const sessions = new Set<ServerHttp2Session>()
  const server: Http2Server = createServer()
  server.on("session", (session) => {
    sessions.add(session)
    session.on("close", () => sessions.delete(session))
  })
  server.on("stream", (stream, headers) => {
    const chunks: Buffer[] = []
    stream.on("data", (chunk: Buffer) => chunks.push(chunk))
    stream.on("end", () => {
      const seen = { headers, body: Buffer.concat(chunks).toString("utf8") }
      requests.push(seen)
      const reply = answer(seen, requests.length)
      if (reply === "hang") return
      stream.respond({ ":status": reply.status })
      stream.end(reply.body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    requests,
    sessionCount: () => sessions.size,
    url: `http://127.0.0.1:${port}`,
    dropSessions: () => {
      for (const session of sessions) session.destroy()
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const session of sessions) session.destroy()
        server.close(() => resolve())
      }),
  }
}

type Fake = Awaited<ReturnType<typeof fakeApns>>

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function serve(answer: (seen: Seen, count: number) => Answer) {
  const fake = await fakeApns(answer)
  cleanups.push(fake.close)
  return fake
}

const TEAM = "ABCDE12345"
const KEY_ID = "ZYXWV98765"
const TOPIC = "com.example.eido"
const TOKEN = "ab".repeat(32)
const PAYLOAD = apnsPayload("approval_waiting", "event-1")

function p256(): { pem: string; privateKey: KeyObject; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  })
  return {
    pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    privateKey,
    publicKey,
  }
}

function senderFor(
  fake: Fake,
  pem: string | undefined,
  extra: { now?: () => number; timeoutMs?: number } = {}
): ApnsSender {
  const sender = createApnsSender({
    key: () => Promise.resolve(pem),
    teamId: TEAM,
    keyId: KEY_ID,
    topic: TOPIC,
    environment: "production",
    connect: () => http2Connect(fake.url),
    ...extra,
  })
  cleanups.push(() => sender.close())
  return sender
}

function header(seen: Seen, name: string): string {
  const value = seen.headers[name]
  if (typeof value !== "string") throw new Error(`no ${name} header`)
  return value
}

describe("apnsPayload", () => {
  it("carries a category and an id, and a localisation key instead of any text", () => {
    expect(JSON.parse(apnsPayload("recovery_started", "evt-9"))).toEqual({
      aps: {
        alert: { "loc-key": "recovery_started" },
        category: "recovery_started",
        "mutable-content": 1,
      },
      v: 1,
      category: "recovery_started",
      id: "evt-9",
    })
  })

  it.each(["", "x".repeat(65)])("refuses an id of the wrong size", (id) => {
    expect(() => apnsPayload("approval_waiting", id)).toThrow(
      "invalid event id"
    )
  })
})

describe("isApnsKey", () => {
  it("accepts an EC P-256 key and nothing else", () => {
    expect(isApnsKey(p256().pem)).toBe(true)
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString()
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString()
    expect(isApnsKey(p384)).toBe(false)
    expect(isApnsKey(rsa)).toBe(false)
    expect(isApnsKey("-----BEGIN " + "PRIVATE KEY-----\nnope\n")).toBe(false)
    expect(isApnsKey("")).toBe(false)
  })
})

describe("providerToken", () => {
  it("is an ES256 JWT that the matching public key verifies and no other key does", () => {
    const { privateKey, publicKey } = p256()
    const jwt = providerToken(privateKey, TEAM, KEY_ID, 1_700_000_000)
    const [header64, claims64, signature64] = jwt.split(".")
    expect(
      JSON.parse(Buffer.from(header64 ?? "", "base64url").toString())
    ).toEqual({ alg: "ES256", kid: KEY_ID })
    expect(
      JSON.parse(Buffer.from(claims64 ?? "", "base64url").toString())
    ).toEqual({ iss: TEAM, iat: 1_700_000_000 })
    const signed = Buffer.from(`${header64}.${claims64}`)
    const signature = Buffer.from(signature64 ?? "", "base64url")
    expect(signature.length).toBe(64)
    const verifies = (candidate: KeyObject) =>
      verifyBytes(
        "sha256",
        signed,
        { key: candidate, dsaEncoding: "ieee-p1363" },
        signature
      )
    expect(verifies(publicKey)).toBe(true)
    expect(verifies(p256().publicKey)).toBe(false)
  })
})

describe("createApnsSender", () => {
  it("posts the payload to the device path with token auth and the app's topic", async () => {
    const { pem, publicKey } = p256()
    const fake = await serve(() => ({ status: 200 }))
    const sender = senderFor(fake, pem, { now: () => 1_700_000_000_000 })
    const sent = await sender.send(TOKEN, PAYLOAD, 1_700_000_060)
    expect(sent).toEqual({ kind: "answered", response: { status: 200 } })
    const [seen] = fake.requests
    if (seen === undefined) throw new Error("nothing arrived")
    expect(seen.headers[":method"]).toBe("POST")
    expect(seen.headers[":path"]).toBe(`/3/device/${TOKEN}`)
    expect(header(seen, "apns-topic")).toBe(TOPIC)
    expect(header(seen, "apns-push-type")).toBe("alert")
    expect(header(seen, "apns-priority")).toBe("10")
    expect(header(seen, "apns-expiration")).toBe("1700000060")
    expect(header(seen, "content-type")).toBe("application/json")
    expect(header(seen, "apns-id")).toMatch(/^[0-9a-f-]{36}$/)
    expect(seen.body).toBe(PAYLOAD)
    const jwt = header(seen, "authorization").replace(/^bearer /, "")
    const [h, c, s] = jwt.split(".")
    expect(JSON.parse(Buffer.from(c ?? "", "base64url").toString())).toEqual({
      iss: TEAM,
      iat: 1_700_000_000,
    })
    expect(
      verifyBytes(
        "sha256",
        Buffer.from(`${h}.${c}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(s ?? "", "base64url")
      )
    ).toBe(true)
  }, 30_000)

  it.each([
    [400, '{"reason":"BadDeviceToken"}', "BadDeviceToken"],
    [410, '{"reason":"Unregistered","timestamp":1}', "Unregistered"],
    [429, '{"reason":"TooManyRequests"}', "TooManyRequests"],
    [503, '{"reason":"ServiceUnavailable"}', "ServiceUnavailable"],
    [500, "", undefined],
  ])(
    "reports status %i and its reason",
    async (status, body, reason) => {
      const fake = await serve(() => ({ status, body }))
      const sent = await senderFor(fake, p256().pem).send(TOKEN, PAYLOAD, 100)
      expect(sent).toEqual({
        kind: "answered",
        response: reason === undefined ? { status } : { status, reason },
      })
    },
    30_000
  )

  it.each([
    "not json",
    '{"reason":"has spaces and <b>"}',
    '{"reason":7}',
    "[]",
  ])(
    "reports no reason for an answer body of %s",
    async (body) => {
      const fake = await serve(() => ({ status: 400, body }))
      const sent = await senderFor(fake, p256().pem).send(TOKEN, PAYLOAD, 100)
      expect(sent).toEqual({ kind: "answered", response: { status: 400 } })
    },
    30_000
  )

  it("signs one provider token for 30 minutes of sends and a new one after", async () => {
    let time = 1_700_000_000_000
    const fake = await serve(() => ({ status: 200 }))
    const sender = senderFor(fake, p256().pem, { now: () => time })
    await sender.send(TOKEN, PAYLOAD, 100)
    time += 29 * 60_000
    await sender.send(TOKEN, PAYLOAD, 100)
    time += 2 * 60_000
    await sender.send(TOKEN, PAYLOAD, 100)
    const tokens = fake.requests.map((r) => header(r, "authorization"))
    expect(tokens[1]).toBe(tokens[0])
    expect(tokens[2]).not.toBe(tokens[0])
  }, 30_000)

  it("signs a new provider token after APNs says the old one expired, without resending", async () => {
    let time = 1_700_000_000_000
    const fake = await serve((_seen, count) =>
      count === 1
        ? { status: 403, body: '{"reason":"ExpiredProviderToken"}' }
        : { status: 200 }
    )
    const sender = senderFor(fake, p256().pem, { now: () => time })
    expect(await sender.send(TOKEN, PAYLOAD, 100)).toEqual({
      kind: "answered",
      response: { status: 403, reason: "ExpiredProviderToken" },
    })
    expect(fake.requests.length).toBe(1)
    time += 1_000
    await sender.send(TOKEN, PAYLOAD, 100)
    const [first, second] = fake.requests.map((r) => header(r, "authorization"))
    expect(second).not.toBe(first)
  }, 30_000)

  it("keeps the provider token after a 403 for another reason", async () => {
    let time = 1_700_000_000_000
    const fake = await serve((_seen, count) =>
      count === 1
        ? { status: 403, body: '{"reason":"BadTopic"}' }
        : { status: 200 }
    )
    const sender = senderFor(fake, p256().pem, { now: () => time })
    await sender.send(TOKEN, PAYLOAD, 100)
    time += 1_000
    await sender.send(TOKEN, PAYLOAD, 100)
    const [first, second] = fake.requests.map((r) => header(r, "authorization"))
    expect(second).toBe(first)
  }, 30_000)

  it("reuses one HTTP/2 session and opens another after the server drops it", async () => {
    const fake = await serve(() => ({ status: 200 }))
    const sender = senderFor(fake, p256().pem)
    await sender.send(TOKEN, PAYLOAD, 100)
    await sender.send(TOKEN, PAYLOAD, 100)
    expect(fake.sessionCount()).toBe(1)
    fake.dropSessions()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await sender.send(TOKEN, PAYLOAD, 100)).toEqual({
      kind: "answered",
      response: { status: 200 },
    })
    expect(fake.requests.length).toBe(3)
  }, 30_000)

  it("sends nothing when the vault has no key or a key of the wrong kind", async () => {
    const fake = await serve(() => ({ status: 200 }))
    expect(await senderFor(fake, undefined).send(TOKEN, PAYLOAD, 100)).toEqual({
      kind: "unavailable",
    })
    expect(
      await senderFor(fake, "-----BEGIN " + "PRIVATE KEY-----\nbad\n").send(
        TOKEN,
        PAYLOAD,
        100
      )
    ).toEqual({ kind: "unavailable" })
    expect(fake.requests).toEqual([])
  }, 30_000)

  it("reports no answer when the server is unreachable, without throwing", async () => {
    const fake = await fakeApns(() => ({ status: 200 }))
    const url = fake.url
    await fake.close()
    const sender = createApnsSender({
      key: () => Promise.resolve(p256().pem),
      teamId: TEAM,
      keyId: KEY_ID,
      topic: TOPIC,
      environment: "production",
      connect: () => http2Connect(url),
    })
    cleanups.push(() => sender.close())
    expect(await sender.send(TOKEN, PAYLOAD, 100)).toEqual({ kind: "failed" })
  }, 30_000)

  it("gives up on a request APNs never answers", async () => {
    const fake = await serve(() => "hang")
    const sender = senderFor(fake, p256().pem, { timeoutMs: 100 })
    expect(await sender.send(TOKEN, PAYLOAD, 100)).toEqual({ kind: "failed" })
  }, 30_000)

  it("reports no answer when the vault read fails", async () => {
    const sender = createApnsSender({
      key: () => Promise.reject(new Error("vault locked")),
      teamId: TEAM,
      keyId: KEY_ID,
      topic: TOPIC,
      environment: "production",
      connect: () => {
        throw new Error("must not connect")
      },
    })
    expect(await sender.send(TOKEN, PAYLOAD, 100)).toEqual({ kind: "failed" })
  })

  it.each([
    ["production", "https://api.push.apple.com"],
    ["development", "https://api.sandbox.push.apple.com"],
  ] as const)(
    "dials only the %s host, and no other, for its environment",
    async (environment, authority) => {
      const fake = await serve(() => ({ status: 200 }))
      const dialled: string[] = []
      const sender = createApnsSender({
        key: () => Promise.resolve(p256().pem),
        teamId: TEAM,
        keyId: KEY_ID,
        topic: TOPIC,
        environment,
        connect: (target) => {
          dialled.push(target)
          return http2Connect(fake.url)
        },
      })
      cleanups.push(() => sender.close())
      await sender.send(TOKEN, PAYLOAD, 100)
      expect(dialled).toEqual([authority])
    },
    30_000
  )
})
