import {
  createDecipheriv,
  createECDH,
  createHmac,
  randomBytes,
  randomUUID,
} from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import {
  prepareControlApproval,
  withControlApproval,
} from "./control-approvals"
import { propose } from "./intents"
import {
  connectorStoppedPayload,
  createPushNotifier,
  deliveryAction,
  executionPayload,
  probePayload,
  pushPayload,
  recoveryPayload,
} from "./push-notify"
import { pushReliability, recordReceipts } from "./push-reliability"
import { encryptPush, generateVapidPrivateKey } from "./push-crypto"
import {
  PushHostRefused,
  checkedSubscription,
  preparePushRegistration,
  pushEgressAllowed,
  pushSubscriptions,
  registerPushSubscription,
  removePushSubscription,
  retireUnsupportedPushSubscriptions,
} from "./push-subscriptions"
import { suggest } from "./routines/suggestions"
import type { RoutineContent } from "./routines/suggestions"
import { auditRows, controlAuthorization, sample, setup } from "./test-fixtures"

function keys() {
  const receiver = createECDH("prime256v1")
  receiver.generateKeys()
  return {
    p256dh: receiver
      .getPublicKey(undefined, "uncompressed")
      .toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  }
}

/**
 * Stores a signed subscription the way registration did before push hosts were checked (#789):
 * the same approval binding, row and audit entry, without `checkedSubscription`. It stands for a
 * subscription already in a gate's database when it upgrades.
 */
function storeUncheckedSubscription(
  db: DatabaseSync,
  subscription: { endpoint: string; p256dh: string; auth: string }
): string {
  const target = `push:${payloadHash(subscription.endpoint)}`
  const binding = {
    origin: new URL(subscription.endpoint).origin,
    endpointHash: payloadHash(subscription.endpoint),
    keysHash: payloadHash({
      p256dh: subscription.p256dh,
      auth: subscription.auth,
    }),
  }
  const hash = payloadHash(binding)
  const prepared = prepareControlApproval(db, "policy.set", target, binding)
  return withControlApproval(
    db,
    "policy.set",
    target,
    hash,
    controlAuthorization(db, prepared),
    (ref, approvalId) => {
      const id = randomUUID()
      db.prepare(
        "INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at, revoked_at, approval_id) VALUES (?, ?, ?, ?, ?, NULL, ?)"
      ).run(
        id,
        subscription.endpoint,
        subscription.p256dh,
        subscription.auth,
        new Date().toISOString(),
        approvalId
      )
      const { seq } = append(db, {
        actor: "approver",
        action: "push.registered",
        target,
        detailHash: payloadHash({
          subscriptionHash: hash,
          approvalRefHash: ref,
        }),
      })
      return { result: id, auditSeq: seq }
    }
  )
}

function privateKey(): string {
  return generateVapidPrivateKey()
}

function requestUrl(value: string | URL | Request): string {
  return typeof value === "string"
    ? value
    : value instanceof URL
      ? value.href
      : value.url
}

function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, size: number): Buffer {
  const prk = createHmac("sha256", salt).update(ikm).digest()
  return createHmac("sha256", prk)
    .update(info)
    .update(Buffer.from([1]))
    .digest()
    .subarray(0, size)
}

/** Decrypts an RFC 8291 aes128gcm body with the receiver's own keys, as the phone would. */
function open(
  body: Uint8Array,
  receiver: ReturnType<typeof createECDH>,
  auth: string
): string {
  const wire = Buffer.from(body)
  const salt = wire.subarray(0, 16)
  const keyLength = wire.readUInt8(20)
  const senderPublic = wire.subarray(21, 21 + keyLength)
  const ikm = hkdf(
    Buffer.from(auth, "base64url"),
    receiver.computeSecret(senderPublic),
    Buffer.concat([
      Buffer.from("WebPush: info\0"),
      receiver.getPublicKey(undefined, "uncompressed"),
      senderPublic,
    ]),
    32
  )
  const cek = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16)
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12)
  const record = wire.subarray(21 + keyLength)
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce)
  decipher.setAuthTag(record.subarray(-16))
  const padded = Buffer.concat([
    decipher.update(record.subarray(0, -16)),
    decipher.final(),
  ])
  // After the text stand the 0x02 delimiter and the zeros of the padding.
  return padded.subarray(0, padded.lastIndexOf(2)).toString("utf8")
}

function subscribeWithKeys(s: ReturnType<typeof setup>, name: string) {
  const receiver = createECDH("prime256v1")
  receiver.generateKeys()
  const auth = randomBytes(16).toString("base64url")
  const subscription = {
    endpoint: `https://web.push.apple.com/send/${name}`,
    p256dh: receiver
      .getPublicKey(undefined, "uncompressed")
      .toString("base64url"),
    auth,
  }
  const id = registerPushSubscription(
    s.db,
    subscription,
    controlAuthorization(s.db, preparePushRegistration(s.db, subscription))
  )
  return { id, endpoint: subscription.endpoint, receiver, auth }
}

describe("count-only Web Push", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }))
  afterEach(() => vi.useRealTimers())

  it.each([
    "http://web.push.apple.com/send",
    "https://web.push.apple.com:444/send",
    "https://user@web.push.apple.com/send",
    "https://web.push.apple.com/send#fragment",
    "https://localhost/send",
    "https://127.0.0.1/send",
    "https://web.push.apple.com/old/../send",
  ])("rejects an unsafe or noncanonical endpoint: %s", (endpoint) => {
    expect(() => checkedSubscription({ endpoint, ...keys() })).toThrow(
      "invalid push subscription"
    )
  })

  it("refuses a subscription whose authentication secret is malformed", () => {
    expect(() =>
      checkedSubscription({
        endpoint: "https://web.push.apple.com/send",
        ...keys(),
        auth: "short",
      })
    ).toThrow("invalid push subscription")
  })

  it.each([
    "https://push.example.invalid/send",
    "https://web.push.apple.com.example.invalid/send",
    "https://example.invalid/web.push.apple.com/send",
  ])(
    "refuses a well-formed endpoint on a push host the gate does not send to: %s",
    (endpoint) => {
      expect(() => checkedSubscription({ endpoint, ...keys() })).toThrow(
        PushHostRefused
      )
    }
  )

  it("refuses to prepare or register a subscription on another push host, storing nothing", () => {
    const s = setup()
    try {
      const allowed = {
        endpoint: "https://web.push.apple.com/send/approved",
        ...keys(),
      }
      // A valid passkey approval, so only the host can be what refuses the registration.
      const authorization = controlAuthorization(
        s.db,
        preparePushRegistration(s.db, allowed)
      )
      const elsewhere = {
        ...allowed,
        endpoint: "https://push.example.invalid/send/approved",
      }
      const audited = auditRows(s.db).length
      expect(() => preparePushRegistration(s.db, elsewhere)).toThrow(
        PushHostRefused
      )
      expect(() =>
        registerPushSubscription(s.db, elsewhere, authorization)
      ).toThrow(PushHostRefused)
      expect(pushSubscriptions(s.db)).toEqual([])
      expect(auditRows(s.db).length).toBe(audited)
      // The refusal spent nothing: the same approval still registers the allowed endpoint.
      expect(
        typeof registerPushSubscription(s.db, allowed, authorization)
      ).toBe("string")
    } finally {
      s.cleanup()
    }
  })

  it("never posts to a stored subscription on another push host, for a count or a recovery alert", async () => {
    const s = setup()
    let time = 1_000
    const id = storeUncheckedSubscription(s.db, {
      endpoint: "https://push.example.invalid/send/stored",
      ...keys(),
    })
    // A control stored the same way on the allowed host: it must be posted, so the refusal above
    // comes from the host check and not from the helper's stored authority.
    storeUncheckedSubscription(s.db, {
      endpoint: "https://web.push.apple.com/send/stored",
      ...keys(),
    })
    const sent: string[] = []
    const notifier = createPushNotifier({
      db: s.db,
      now: () => time,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: (url) => {
        sent.push(requestUrl(url))
        return Promise.resolve(new Response(null, { status: 201 }))
      },
    })
    try {
      const result = propose(s.db, s.policy, {
        intent: sample("email.send"),
        origin: "reactive",
      })
      expect(result.ok).toBe(true)
      notifier.notifyPending()
      time = 61_000
      expect(await notifier.flushDue()).toBe(true)
      await notifier.notifyRecovery()
      expect(sent).toEqual([
        "https://web.push.apple.com/send/stored",
        "https://web.push.apple.com/send/stored",
      ])
      // Retired, not refused again: the one audit row is the system removal, and no flush or
      // recovery alert adds a refused-egress row for it.
      expect(
        auditRows(s.db)
          .filter((row) => row.target === id)
          .map((row) => [row.actor, row.action])
      ).toEqual([["system", "push.removed"]])
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("retires a stored subscription on another push host once, keeping the row and the allowed one", () => {
    const s = setup()
    const elsewhere = storeUncheckedSubscription(s.db, {
      endpoint: "https://fcm.example.invalid/send/chrome",
      ...keys(),
    })
    const apple = storeUncheckedSubscription(s.db, {
      endpoint: "https://web.push.apple.com/send/kept",
      ...keys(),
    })
    try {
      expect(pushSubscriptions(s.db).map(({ id }) => id)).toEqual([apple])
      // Listing again, and each of the sender's own reads, adds nothing.
      pushSubscriptions(s.db)
      retireUnsupportedPushSubscriptions(s.db)
      const removed = auditRows(s.db).filter(
        (row) => row.action === "push.removed"
      )
      expect(removed.map((row) => [row.actor, row.target])).toEqual([
        ["system", elsewhere],
      ])
      // Revoked, not deleted: the row is still there for the owner's records.
      expect(
        s.db
          .prepare("SELECT revoked_at FROM push_subscriptions WHERE id = ?")
          .get(elsewhere)?.["revoked_at"]
      ).toEqual(expect.any(String))
      expect(
        s.db
          .prepare("SELECT revoked_at FROM push_subscriptions WHERE id = ?")
          .get(apple)?.["revoked_at"]
      ).toBeNull()
    } finally {
      s.cleanup()
    }
  })

  it("writes no refused-egress audit row on any flush for a subscription on another push host", async () => {
    const s = setup()
    let time = 1_000
    storeUncheckedSubscription(s.db, {
      endpoint: "https://fcm.example.invalid/send/chrome",
      ...keys(),
    })
    const notifier = createPushNotifier({
      db: s.db,
      now: () => time,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: () => Promise.reject(new Error("nothing may be sent")),
    })
    try {
      expect(
        propose(s.db, s.policy, {
          intent: sample("email.send"),
          origin: "reactive",
        }).ok
      ).toBe(true)
      for (let flush = 0; flush < 3; flush += 1) {
        notifier.notifyPending()
        time += 61_000
        expect(await notifier.flushDue()).toBe(true)
        await notifier.notifyRecovery()
      }
      expect(
        auditRows(s.db).filter((row) => row.action.includes("refused_egress"))
      ).toEqual([])
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("requires signed endpoint authority at egress and revokes it on removal", () => {
    const s = setup()
    try {
      const subscription = {
        endpoint: "https://web.push.apple.com/send/auth",
        ...keys(),
      }
      expect(() => registerPushSubscription(s.db, subscription)).toThrow(
        "control approval refused"
      )
      const prepared = preparePushRegistration(s.db, subscription)
      const authorization = controlAuthorization(s.db, prepared)
      const id = registerPushSubscription(s.db, subscription, authorization)
      const stored = pushSubscriptions(s.db).find((item) => item.id === id)
      if (stored === undefined)
        throw new Error("signed subscription is missing")
      expect(pushEgressAllowed(s.db, stored)).toBe(true)
      expect(() =>
        registerPushSubscription(s.db, subscription, authorization)
      ).toThrow("control approval refused")
      removePushSubscription(s.db, id)
      expect(pushEgressAllowed(s.db, stored)).toBe(false)
      const auditCount = auditRows(s.db).length
      removePushSubscription(s.db, id)
      expect(auditRows(s.db).length).toBe(auditCount)
    } finally {
      s.cleanup()
    }
  })

  it("invariant: removing a subscription ends a registration that was signed before it", () => {
    const s = setup()
    try {
      const subscription = {
        endpoint: "https://web.push.apple.com/send/auth",
        ...keys(),
      }
      const signed = () =>
        controlAuthorization(s.db, preparePushRegistration(s.db, subscription))
      const id = registerPushSubscription(s.db, subscription, signed())
      const held = signed()
      removePushSubscription(s.db, id)
      expect(() => registerPushSubscription(s.db, subscription, held)).toThrow(
        "control approval refused: something changed since"
      )
      expect(pushSubscriptions(s.db)).toEqual([])
    } finally {
      s.cleanup()
    }
  })

  it("does not read the vault or send when nobody is subscribed", async () => {
    const s = setup()
    let time = 1_000
    let keyReads = 0
    const notifier = createPushNotifier({
      db: s.db,
      now: () => time,
      subject: "mailto:ops@example.invalid",
      privateKey: () => {
        keyReads++
        return Promise.resolve(privateKey())
      },
      fetch: () => Promise.reject(new Error("there is no approved endpoint")),
    })
    try {
      const proposed = propose(s.db, s.policy, {
        intent: sample("email.send"),
        origin: "reactive",
      })
      expect(proposed.ok).toBe(true)
      notifier.notifyPending()
      time = 61_000
      expect(await notifier.flushDue()).toBe(true)
      expect(keyReads).toBe(0)
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("keeps a subscription after a temporary push-service failure", async () => {
    const s = setup()
    let time = 1_000
    const subscription = {
      endpoint: "https://web.push.apple.com/send/retry",
      ...keys(),
    }
    const id = registerPushSubscription(
      s.db,
      subscription,
      controlAuthorization(s.db, preparePushRegistration(s.db, subscription))
    )
    const notifier = createPushNotifier({
      db: s.db,
      now: () => time,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: () => Promise.resolve(new Response(null, { status: 503 })),
    })
    try {
      const proposed = propose(s.db, s.policy, {
        intent: sample("email.send"),
        origin: "reactive",
      })
      expect(proposed.ok).toBe(true)
      notifier.notifyPending()
      time = 61_000
      expect(await notifier.flushDue()).toBe(true)
      expect(pushSubscriptions(s.db).map((item) => item.id)).toEqual([id])
      expect(
        auditRows(s.db).some(
          (row) => row.action === "push.failed.503" && row.target === id
        )
      ).toBe(true)
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("sends every kind of alert at one length, so the push service cannot tell them apart", () => {
    const { p256dh, auth } = keys()
    const lengths = [
      pushPayload(1),
      pushPayload(1_000),
      recoveryPayload(),
      executionPayload("unknown"),
      connectorStoppedPayload(),
      probePayload("p".repeat(64), Date.now()),
    ].map((text) => encryptPush(Buffer.from(text), p256dh, auth).length)
    expect(new Set(lengths).size).toBe(1)
  })

  it("refuses a negative or non-integer count before it can reach the wire", () => {
    expect(() => pushPayload(-1)).toThrow("invalid pending count")
    expect(() => pushPayload(1.5)).toThrow("invalid pending count")
    expect(() => pushPayload(Number.NaN)).toThrow("invalid pending count")
  })

  it("rejects a zero coalescing window and skips delivery when the queue has cleared", async () => {
    const s = setup()
    let time = 1_000
    const options = {
      db: s.db,
      now: () => time,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: () =>
        Promise.reject(new Error("an empty queue must not trigger fetch")),
    }
    try {
      expect(() => createPushNotifier({ ...options, windowMs: 0 })).toThrow(
        "invalid push window"
      )
      const notifier = createPushNotifier(options)
      try {
        notifier.notifyPending()
        time = 61_000
        expect(await notifier.flushDue()).toBe(true)
        expect(
          auditRows(s.db).some((row) => row.action.startsWith("push."))
        ).toBe(false)
      } finally {
        notifier.close()
      }
    } finally {
      s.cleanup()
    }
  })

  it("serializes only version and pending count across several sensitive intent kinds", () => {
    const s = setup()
    try {
      const kinds = ["email.send", "email.reply", "email.forward"] as const
      const sensitive = [
        "secret-subject-a",
        "private-recipient@example.invalid",
        "secret-body-b",
      ]
      for (const [index, kind] of kinds.entries()) {
        const intent = sample(kind, {
          to: [sensitive[1]],
          ...(kind === "email.send" ? { subject: sensitive[0] } : {}),
          ...(kind === "email.forward" ? {} : { body: sensitive[2] }),
        })
        const result = propose(s.db, s.policy, { intent, origin: "reactive" })
        expect(result.ok).toBe(true)
        const wire = pushPayload(
          Number(
            s.db
              .prepare(
                "SELECT count(*) AS n FROM intents WHERE state = 'pending'"
              )
              .get()?.["n"]
          )
        )
        expect(wire).toBe(JSON.stringify({ v: 1, pending: index + 1 }))
        for (const secret of sensitive) expect(wire).not.toContain(secret)
        expect(wire).not.toContain(kind)
        expect(wire).not.toContain(JSON.stringify(intent.args))
      }
    } finally {
      s.cleanup()
    }
  })

  it.each([404, 410])(
    "coalesces pending transitions and revokes a %i subscription before retry",
    async (status) => {
      const s = setup()
      let time = 1_000
      const subscription = {
        endpoint: "https://web.push.apple.com/send/one",
        ...keys(),
      }
      const prepared = preparePushRegistration(s.db, subscription)
      const auth = controlAuthorization(s.db, prepared)
      const id = registerPushSubscription(s.db, subscription, auth)
      const sent: string[] = []
      const notifier = createPushNotifier({
        db: s.db,
        now: () => time,
        windowMs: 60_000,
        subject: "mailto:ops@example.invalid",
        privateKey: () => Promise.resolve(privateKey()),
        fetch: (url) => {
          sent.push(requestUrl(url))
          return Promise.resolve(new Response(null, { status }))
        },
      })
      try {
        for (const kind of ["email.send", "email.reply"] as const) {
          const result = propose(s.db, s.policy, {
            intent: sample(kind),
            origin: "reactive",
          })
          expect(result.ok).toBe(true)
          notifier.notifyPending()
        }
        expect(await notifier.flushDue()).toBe(false)
        time = 61_000
        expect(await notifier.flushDue()).toBe(true)
        expect(sent).toEqual([subscription.endpoint])
        expect(pushSubscriptions(s.db)).toEqual([])
        notifier.notifyPending()
        time = 121_000
        expect(await notifier.flushDue()).toBe(true)
        expect(sent).toEqual([subscription.endpoint])
        expect(
          auditRows(s.db).some(
            (row) => row.action === `push.gone.${status}` && row.target === id
          )
        ).toBe(true)
      } finally {
        notifier.close()
        s.cleanup()
      }
    }
  )

  it("refuses and audits an endpoint changed after its signed approval", async () => {
    const s = setup()
    let time = 1_000
    const subscription = {
      endpoint: "https://web.push.apple.com/send/one",
      ...keys(),
    }
    const prepared = preparePushRegistration(s.db, subscription)
    const auth = controlAuthorization(s.db, prepared)
    const id = registerPushSubscription(s.db, subscription, auth)
    s.db
      .prepare("UPDATE push_subscriptions SET endpoint = ? WHERE id = ?")
      .run("https://web.push.apple.com/send/attacker", id)
    const sent: string[] = []
    const notifier = createPushNotifier({
      db: s.db,
      now: () => time,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: (url) => {
        sent.push(requestUrl(url))
        return Promise.resolve(new Response(null, { status: 201 }))
      },
    })
    try {
      const result = propose(s.db, s.policy, {
        intent: sample("email.send"),
        origin: "reactive",
      })
      expect(result.ok).toBe(true)
      notifier.notifyPending()
      time = 61_000
      expect(await notifier.flushDue()).toBe(true)
      expect(sent).toEqual([])
      expect(
        auditRows(s.db).some(
          (row) => row.action === "push.refused_egress" && row.target === id
        )
      ).toBe(true)
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("keeps a pending window durable across notifier restart and sends once when the key is available", async () => {
    const s = setup()
    let time = 1_000
    // This test advances its injected clock directly; keep real timers from
    // claiming the window if the macOS runner pauses while the test is active.
    const windowMs = 24 * 60 * 60 * 1_000
    const subscription = {
      endpoint: "https://web.push.apple.com/send/two",
      ...keys(),
    }
    const id = registerPushSubscription(
      s.db,
      subscription,
      controlAuthorization(s.db, preparePushRegistration(s.db, subscription))
    )
    const proposed = propose(s.db, s.policy, {
      intent: sample("email.send"),
      origin: "reactive",
    })
    expect(proposed.ok).toBe(true)
    const first = createPushNotifier({
      db: s.db,
      now: () => time,
      windowMs,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(undefined),
      fetch: () => Promise.reject(new Error("should not fetch without a key")),
    })
    first.notifyPending()
    first.close()
    const sent: string[] = []
    const second = createPushNotifier({
      db: s.db,
      now: () => time,
      windowMs,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: (url) => {
        sent.push(requestUrl(url))
        return Promise.resolve(new Response(null, { status: 201 }))
      },
    })
    try {
      time = 1_000 + windowMs
      expect(await second.flushDue()).toBe(true)
      expect(await second.flushDue()).toBe(false)
      expect(sent).toEqual([subscription.endpoint])
      expect(
        auditRows(s.db)
          .filter((row) => row.action === "push.sent.201")
          .map((row) => row.target)
      ).toEqual([id])
      second.notifyPending()
      time = 1_000 + 2 * windowMs
      expect(await second.flushDue()).toBe(true)
      expect(sent).toEqual([subscription.endpoint, subscription.endpoint])
      expect(
        auditRows(s.db)
          .filter((row) => row.action === "push.sent.201")
          .map((row) => row.target)
      ).toEqual([id, id])
    } finally {
      second.close()
      s.cleanup()
    }
  })

  it("audits a missing vault key and a failed push service without leaking the endpoint", async () => {
    const s = setup()
    let time = 1_000
    const subscription = {
      endpoint: "https://web.push.apple.com/send/three",
      ...keys(),
    }
    const id = registerPushSubscription(
      s.db,
      subscription,
      controlAuthorization(s.db, preparePushRegistration(s.db, subscription))
    )
    const proposed = propose(s.db, s.policy, {
      intent: sample("email.send"),
      origin: "reactive",
    })
    expect(proposed.ok).toBe(true)
    let key: string | undefined
    let calls = 0
    const notifier = createPushNotifier({
      db: s.db,
      now: () => time,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(key),
      fetch: () => {
        calls++
        return Promise.reject(new Error("synthetic network failure"))
      },
    })
    try {
      notifier.notifyPending()
      time = 61_000
      expect(await notifier.flushDue()).toBe(true)
      expect(calls).toBe(0)
      key = privateKey()
      notifier.notifyPending()
      time = 121_000
      expect(await notifier.flushDue()).toBe(true)
      expect(calls).toBe(1)
      expect(
        auditRows(s.db)
          .filter((row) => row.target === id)
          .map((row) => row.action)
      ).toEqual(["push.unavailable", "push.failed.error"])
      expect(JSON.stringify(auditRows(s.db))).not.toContain(
        subscription.endpoint
      )
    } finally {
      notifier.close()
      s.cleanup()
    }
  })
})

describe("recovery alert push (issue 682)", () => {
  function subscribed(s: ReturnType<typeof setup>, names: string[]) {
    return names.map((name) => {
      const subscription = {
        endpoint: `https://web.push.apple.com/send/${name}`,
        ...keys(),
      }
      const id = registerPushSubscription(
        s.db,
        subscription,
        controlAuthorization(s.db, preparePushRegistration(s.db, subscription))
      )
      return { id, endpoint: subscription.endpoint }
    })
  }

  it("carries only that a recovery started", () => {
    expect(recoveryPayload()).toBe('{"v":1,"recovery":"started"}')
  })

  it("sends at once to every verified subscription, with no coalescing window", async () => {
    const s = setup()
    const targets = subscribed(s, ["one", "two"])
    const sent: string[] = []
    const notifier = createPushNotifier({
      db: s.db,
      now: () => 5_000,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: (url) => {
        sent.push(requestUrl(url))
        return Promise.resolve(new Response(null, { status: 201 }))
      },
    })
    try {
      await notifier.notifyRecovery()
      expect(sent.sort()).toEqual(targets.map((t) => t.endpoint).sort())
      const audited = auditRows(s.db)
        .filter((row) => row.action === "push.recovery_sent.201")
        .map((row) => row.target)
        .sort()
      expect(audited).toEqual(targets.map((t) => t.id).sort())
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("revokes a gone subscription, keeps one that failed, and still reaches the others", async () => {
    const s = setup()
    const [gone, failing, fine] = subscribed(s, ["gone", "failing", "fine"])
    if (gone === undefined || failing === undefined || fine === undefined)
      throw new Error("no subscriptions")
    const statuses = new Map([
      [gone.endpoint, 410],
      [failing.endpoint, 503],
      [fine.endpoint, 201],
    ])
    const notifier = createPushNotifier({
      db: s.db,
      now: () => 5_000,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: (url) =>
        Promise.resolve(
          new Response(null, { status: statuses.get(requestUrl(url)) ?? 500 })
        ),
    })
    try {
      await notifier.notifyRecovery()
      expect(
        pushSubscriptions(s.db)
          .map((item) => item.id)
          .sort()
      ).toEqual([failing.id, fine.id].sort())
      const outcomes = auditRows(s.db)
        .filter((row) => row.action.startsWith("push.recovery_"))
        .map((row) => [row.action, row.target])
        .sort()
      expect(outcomes).toEqual(
        [
          ["push.recovery_gone.410", gone.id],
          ["push.recovery_failed.503", failing.id],
          ["push.recovery_sent.201", fine.id],
        ].sort()
      )
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("does not read the vault or send when nobody is subscribed or the notifier is closed", async () => {
    const s = setup()
    let keyReads = 0
    const notifier = createPushNotifier({
      db: s.db,
      subject: "mailto:ops@example.invalid",
      privateKey: () => {
        keyReads++
        return Promise.resolve(privateKey())
      },
      fetch: () => Promise.reject(new Error("nothing may be sent")),
    })
    try {
      await notifier.notifyRecovery()
      subscribed(s, ["late"])
      notifier.close()
      await notifier.notifyRecovery()
      expect(keyReads).toBe(0)
    } finally {
      s.cleanup()
    }
  })

  it("audits an unavailable key and an egress that is no longer approved", async () => {
    const s = setup()
    const [first, second] = subscribed(s, ["first", "second"])
    if (first === undefined || second === undefined)
      throw new Error("no subscriptions")
    s.db
      .prepare("UPDATE push_subscriptions SET endpoint = ? WHERE id = ?")
      .run("https://web.push.apple.com/send/attacker", second.id)
    const noKey = createPushNotifier({
      db: s.db,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(undefined),
      fetch: () => Promise.reject(new Error("nothing may be sent")),
    })
    try {
      await noKey.notifyRecovery()
      const rows = auditRows(s.db)
        .filter((row) => row.action.startsWith("push.recovery_"))
        .map((row) => [row.action, row.target])
        .sort()
      expect(rows).toEqual(
        [
          ["push.recovery_unavailable", first.id],
          ["push.recovery_refused_egress", second.id],
        ].sort()
      )
    } finally {
      noKey.close()
      s.cleanup()
    }
  })
})

describe("execution alert push (#952)", () => {
  it.each(["refused", "failed", "unknown"] as const)(
    "carries only the %s outcome, no intent and no version drift",
    (outcome) => {
      expect(executionPayload(outcome)).toBe(`{"v":1,"execution":"${outcome}"}`)
    }
  )

  it("sends the outcome at once to every verified subscription, encrypted for each", async () => {
    const s = setup()
    const targets = [subscribeWithKeys(s, "one"), subscribeWithKeys(s, "two")]
    const bodies = new Map<string, Uint8Array>()
    const notifier = createPushNotifier({
      db: s.db,
      now: () => 5_000,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: (url, init) => {
        bodies.set(requestUrl(url), init?.body as Uint8Array)
        return Promise.resolve(new Response(null, { status: 201 }))
      },
    })
    try {
      await notifier.notifyExecution("unknown")
      expect(bodies.size).toBe(2)
      for (const target of targets) {
        const body = bodies.get(target.endpoint)
        if (body === undefined) throw new Error("nothing was sent")
        expect(open(body, target.receiver, target.auth)).toBe(
          '{"v":1,"execution":"unknown"}'
        )
      }
      expect(
        auditRows(s.db)
          .filter((row) => row.action === "push.execution_sent.201")
          .map((row) => row.target)
          .sort()
      ).toEqual(targets.map((t) => t.id).sort())
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("audits each delivery under push.execution_, never as a pending or recovery push", async () => {
    const s = setup()
    const [gone, failing, fine] = ["gone", "failing", "fine"].map((name) =>
      subscribeWithKeys(s, name)
    )
    if (gone === undefined || failing === undefined || fine === undefined)
      throw new Error("no subscriptions")
    const statuses = new Map([
      [gone.endpoint, 410],
      [failing.endpoint, 503],
      [fine.endpoint, 201],
    ])
    const notifier = createPushNotifier({
      db: s.db,
      now: () => 5_000,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: (url) =>
        Promise.resolve(
          new Response(null, { status: statuses.get(requestUrl(url)) ?? 500 })
        ),
    })
    try {
      await notifier.notifyExecution("refused")
      const pushRows = auditRows(s.db).filter((row) =>
        row.action.startsWith("push.")
      )
      expect(
        pushRows
          .filter((row) => row.action.startsWith("push.execution_"))
          .map((row) => [row.action, row.target])
          .sort()
      ).toEqual(
        [
          ["push.execution_gone.410", gone.id],
          ["push.execution_failed.503", failing.id],
          ["push.execution_sent.201", fine.id],
        ].sort()
      )
      expect(
        pushRows.filter(
          (row) =>
            row.action.startsWith("push.sent") ||
            row.action.startsWith("push.recovery_")
        )
      ).toEqual([])
      expect(pushSubscriptions(s.db).map((item) => item.id)).not.toContain(
        gone.id
      )
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("audits an unavailable key and an egress that is no longer approved, and sends nothing", async () => {
    const s = setup()
    const first = subscribeWithKeys(s, "first")
    const second = subscribeWithKeys(s, "second")
    s.db
      .prepare("UPDATE push_subscriptions SET endpoint = ? WHERE id = ?")
      .run("https://web.push.apple.com/send/attacker", second.id)
    const notifier = createPushNotifier({
      db: s.db,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(undefined),
      fetch: () => Promise.reject(new Error("nothing may be sent")),
    })
    try {
      await notifier.notifyExecution("failed")
      expect(
        auditRows(s.db)
          .filter((row) => row.action.startsWith("push.execution_"))
          .map((row) => [row.action, row.target])
          .sort()
      ).toEqual(
        [
          ["push.execution_unavailable", first.id],
          ["push.execution_refused_egress", second.id],
        ].sort()
      )
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("does not read the vault or send when nobody is subscribed or the notifier is closed", async () => {
    const s = setup()
    let keyReads = 0
    const notifier = createPushNotifier({
      db: s.db,
      subject: "mailto:ops@example.invalid",
      privateKey: () => {
        keyReads++
        return Promise.resolve(privateKey())
      },
      fetch: () => Promise.reject(new Error("nothing may be sent")),
    })
    try {
      await notifier.notifyExecution("refused")
      subscribeWithKeys(s, "late")
      notifier.close()
      await notifier.notifyExecution("refused")
      expect(keyReads).toBe(0)
    } finally {
      s.cleanup()
    }
  })
})

describe("alerts that wait for a phone out of reach", () => {
  /** Every send, as the push service sees it, with what the phone decrypts. */
  function recorded(names: string[], clock = { time: 5_000 }) {
    const came: string[] = []
    const s = setup()
    const targets = names.map((name) => subscribeWithKeys(s, name))
    const sends: { endpoint: string; headers: Headers; text: string }[] = []
    const answer = { status: 201 }
    const notifier = createPushNotifier({
      db: s.db,
      now: () => clock.time,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: (url, init) => {
        const endpoint = requestUrl(url)
        const target = targets.find((item) => item.endpoint === endpoint)
        if (target === undefined) throw new Error("sent to a stranger")
        sends.push({
          endpoint,
          headers: new Headers(init?.headers),
          text: open(init?.body as Uint8Array, target.receiver, target.auth),
        })
        if (answer.status === 0) return Promise.reject(new Error("no network"))
        return Promise.resolve(new Response(null, { status: answer.status }))
      },
      onAlert: (result) => came.push(result),
    })
    /** Lets time pass for the notifier's clock and its timers alike. */
    const pass = async (ms: number) => {
      clock.time += ms
      await vi.advanceTimersByTimeAsync(ms)
    }
    return { s, targets, sends, notifier, clock, answer, pass, came }
  }
  const MINUTE = 60_000
  const HOUR = 60 * MINUTE

  function proposeOne(s: ReturnType<typeof setup>): void {
    const proposed = propose(s.db, s.policy, {
      intent: sample("email.send"),
      origin: "reactive",
    })
    if (!proposed.ok) throw new Error("the sample intent was refused")
  }

  it("keeps every alert for 12 hours, and lets a newer one of its type replace it", async () => {
    const r = recorded(["one", "two"])
    try {
      proposeOne(r.s)
      r.notifier.notifyPending()
      r.clock.time += 60_000
      await r.notifier.flushDue()
      await r.notifier.notifyRecovery()
      await r.notifier.notifyExecution("failed")
      await r.notifier.notifyExecution("unknown")
      await r.notifier.notifyConnectorStopped()
      expect(r.sends).toHaveLength(10)
      expect(new Set(r.sends.map((send) => send.headers.get("ttl")))).toEqual(
        new Set(["43200"])
      )
      const topics = (endpoint: string | undefined) =>
        r.sends
          .filter((send) => send.endpoint === endpoint)
          .map((send) => send.headers.get("topic") ?? "")
      const [pending, recovery, failed, unknown, connector] = topics(
        r.targets[0]?.endpoint
      )
      expect(failed).toBe(unknown)
      expect(new Set([pending, recovery, failed, connector]).size).toBe(4)
      // The push service reads this header: a valid topic, no type name, and not the same for
      // two subscriptions.
      for (const topic of topics(r.targets[0]?.endpoint)) {
        expect(topic).toMatch(/^[A-Za-z0-9_-]{32}$/)
        expect(topics(r.targets[1]?.endpoint)).not.toContain(topic)
      }
    } finally {
      r.notifier.close()
      r.s.cleanup()
    }
  })

  it("says only that a connector stopped, once for several within the window", async () => {
    const r = recorded(["one"])
    try {
      expect(connectorStoppedPayload()).toBe('{"v":1,"connector":"stopped"}')
      await Promise.all([
        r.notifier.notifyConnectorStopped(),
        r.notifier.notifyConnectorStopped(),
      ])
      r.clock.time += 59_999
      await r.notifier.notifyConnectorStopped()
      expect(r.sends.map((send) => send.text)).toEqual([
        '{"v":1,"connector":"stopped"}',
      ])
      r.clock.time += 1
      await r.notifier.notifyConnectorStopped()
      expect(r.sends).toHaveLength(2)
      expect(
        auditRows(r.s.db).filter(
          (row) => row.action === "push.connector_sent.201"
        )
      ).toHaveLength(2)
    } finally {
      r.notifier.close()
      r.s.cleanup()
    }
  })

  it("says only that a routine has something to show or did not run, each once within the window", async () => {
    const r = recorded(["one"])
    try {
      await Promise.all([
        r.notifier.notifyRoutine("result"),
        r.notifier.notifyRoutine("result"),
        r.notifier.notifyRoutine("not_run"),
      ])
      expect(r.sends.map((send) => send.text).sort()).toEqual([
        '{"v":1,"routine":"not_run"}',
        '{"v":1,"routine":"result"}',
      ])
      // Kept apart at the push service, so a result never replaces a step that did not run.
      expect(
        new Set(r.sends.map((send) => send.headers.get("topic"))).size
      ).toBe(2)
      expect(
        auditRows(r.s.db)
          .map((row) => row.action)
          .filter((action) => action.startsWith("push.routine_"))
          .sort()
      ).toEqual([
        "push.routine_not_run_sent.201",
        "push.routine_result_sent.201",
      ])
      r.clock.time += 60_000
      await r.notifier.notifyRoutine("result")
      expect(r.sends).toHaveLength(3)
    } finally {
      r.notifier.close()
      r.s.cleanup()
    }
  })

  it("says of more than a routine may run for what it says of a step that did not run", async () => {
    const r = recorded(["one"])
    try {
      await r.notifier.notifyRoutine("more")
      await r.notifier.notifyRoutine("not_run")
      expect(r.sends.map((send) => send.text)).toEqual([
        '{"v":1,"routine":"not_run"}',
      ])
    } finally {
      r.notifier.close()
      r.s.cleanup()
    }
  })

  it("sends nothing for a suggested routine, which can wait on My day", async () => {
    const r = recorded(["one"])
    try {
      const content = {
        name: "Call",
        when: { type: "mail", answers: true },
        steps: [{ do: "todo", title: "Call" }],
        alert: false,
      } satisfies RoutineContent
      suggest(r.s.db, "claude", content, r.clock.time, new Set())
      r.notifier.notifyPending()
      r.clock.time += 60_000
      await r.notifier.flushDue()
      expect(r.sends).toEqual([])
    } finally {
      r.notifier.close()
      r.s.cleanup()
    }
  })

  it("says who made many changes, where and how many, and never what they were", async () => {
    const r = recorded(["one"])
    try {
      const run = "3f2a9c1e-7b4d-4e8a-9f06-1c2d3e4f5a6b"
      await r.notifier.notifyManyChanges({
        party: "claude",
        area: "todos",
        run,
      })
      await r.notifier.notifyManyChanges({ party: "eido", run })
      expect(r.sends.map((send) => send.text)).toEqual([
        `{"v":1,"changes":100,"party":"claude","area":"todos","run":"${run}"}`,
        `{"v":1,"changes":100,"party":"eido","run":"${run}"}`,
      ])
      expect(
        auditRows(r.s.db).filter(
          (row) => row.action === "push.changes_sent.201"
        )
      ).toHaveLength(2)
    } finally {
      r.notifier.close()
      r.s.cleanup()
    }
  })

  it("sends one alert for a run of writes that ran alone, and another only for a worse outcome", async () => {
    const r = recorded(["one"])
    try {
      await r.notifier.notifyUnaskedExecution("refused")
      await r.notifier.notifyUnaskedExecution("refused")
      await r.notifier.notifyUnaskedExecution("unknown")
      await r.notifier.notifyUnaskedExecution("failed")
      expect(r.sends.map((send) => send.text)).toEqual([
        '{"v":1,"execution":"refused"}',
        '{"v":1,"execution":"unknown"}',
      ])
      // What the owner approved is never held back by them.
      await r.notifier.notifyExecution("refused")
      expect(r.sends).toHaveLength(3)
    } finally {
      r.notifier.close()
      r.s.cleanup()
    }
  })

  it("tells the owner about waiting approvals once the Mac is online again", async () => {
    vi.useFakeTimers()
    const r = recorded(["one"])
    try {
      r.answer.status = 0
      proposeOne(r.s)
      r.notifier.notifyPending()
      await r.pass(MINUTE)
      expect(r.sends).toHaveLength(1)
      // Offline for hours: tried less and less often, at most every 15 minutes.
      await r.pass(MINUTE)
      expect(r.sends).toHaveLength(2)
      for (let i = 0; i < 180; i++) await r.pass(MINUTE)
      const offline = r.sends.length
      expect(offline).toBeGreaterThan(10)
      expect(offline).toBeLessThan(18)
      proposeOne(r.s)
      r.answer.status = 201
      for (let i = 0; i < 60; i++) await r.pass(MINUTE)
      expect(r.sends.slice(offline).map((send) => send.text)).toEqual([
        pushPayload(2),
      ])
    } finally {
      r.notifier.close()
      r.s.cleanup()
      vi.useRealTimers()
    }
  })

  it("lets a new proposal overtake a retry, and stops retrying once nothing waits", async () => {
    vi.useFakeTimers()
    const r = recorded(["one"])
    try {
      r.answer.status = 503
      proposeOne(r.s)
      r.notifier.notifyPending()
      // Tried after 1, 2, 4 and 9 minutes; the next would be 15 minutes later.
      for (let i = 0; i < 9; i++) await r.pass(MINUTE)
      expect(r.sends).toHaveLength(4)
      await r.pass(MINUTE)
      r.answer.status = 201
      proposeOne(r.s)
      r.notifier.notifyPending()
      await r.pass(MINUTE)
      expect(r.sends).toHaveLength(5)

      r.answer.status = 0
      proposeOne(r.s)
      r.notifier.notifyPending()
      await r.pass(MINUTE)
      expect(r.sends).toHaveLength(6)
      r.s.db.prepare("UPDATE intents SET state = 'rejected'").run()
      for (let i = 0; i < 60; i++) await r.pass(MINUTE)
      expect(r.sends).toHaveLength(6)
    } finally {
      r.notifier.close()
      r.s.cleanup()
      vi.useRealTimers()
    }
  })

  it("sends an alert that reached nobody again, the worst of its type, for 12 hours at most", async () => {
    vi.useFakeTimers()
    const r = recorded(["one"])
    try {
      r.answer.status = 0
      await r.notifier.notifyExecution("unknown")
      await r.notifier.notifyExecution("refused")
      await r.notifier.notifyRecovery()
      expect(r.sends).toHaveLength(3)
      r.answer.status = 201
      await r.pass(MINUTE)
      expect(r.sends.slice(3).map((send) => send.text)).toEqual([
        executionPayload("unknown"),
        recoveryPayload(),
      ])
      await r.pass(HOUR)
      expect(r.sends).toHaveLength(5)

      r.answer.status = 0
      await r.notifier.notifyConnectorStopped()
      for (let i = 0; i < 13; i++) await r.pass(HOUR)
      const tried = r.sends.length
      r.answer.status = 201
      await r.pass(HOUR)
      expect(r.sends).toHaveLength(tried)
    } finally {
      r.notifier.close()
      r.s.cleanup()
      vi.useRealTimers()
    }
  })

  it("says what each alert came to, and nothing when there was no device to tell", async () => {
    vi.useFakeTimers()
    const r = recorded(["one", "two"])
    const nobody = recorded([])
    try {
      await r.notifier.notifyExecution("refused")
      r.answer.status = 503
      await r.notifier.notifyExecution("refused")
      r.answer.status = 403
      await r.notifier.notifyExecution("refused")
      expect(r.came).toEqual(["taken", "later", "nobody"])
      await nobody.notifier.notifyExecution("refused")
      expect(nobody.came).toEqual([])
    } finally {
      r.notifier.close()
      nobody.notifier.close()
      r.s.cleanup()
      nobody.s.cleanup()
      vi.useRealTimers()
    }
  })

  it("does not send again what a push service refused for good, or after the gate stops", async () => {
    vi.useFakeTimers()
    const r = recorded(["one"])
    try {
      r.answer.status = 403
      proposeOne(r.s)
      r.notifier.notifyPending()
      await r.pass(MINUTE)
      await r.notifier.notifyRecovery()
      await r.pass(HOUR)
      expect(r.sends).toHaveLength(2)
      r.answer.status = 0
      await r.notifier.notifyRecovery()
      r.notifier.close()
      await r.pass(HOUR)
      expect(r.sends).toHaveLength(3)
    } finally {
      r.notifier.close()
      r.s.cleanup()
      vi.useRealTimers()
    }
  })

  it("tries again inside the window when no push service took the alert", async () => {
    const r = recorded(["one"])
    try {
      r.answer.status = 503
      await r.notifier.notifyConnectorStopped()
      r.answer.status = 201
      await r.notifier.notifyConnectorStopped()
      await r.notifier.notifyConnectorStopped()
      expect(r.sends).toHaveLength(2)
    } finally {
      r.notifier.close()
      r.s.cleanup()
    }
  })
})

describe("push probe (#40)", () => {
  const sentAt = 5_000

  function fixture(names: string[]) {
    const s = setup()
    const targets = names.map((name) => subscribeWithKeys(s, name))
    return { s, targets }
  }

  function notifierFor(
    s: ReturnType<typeof setup>,
    respond: (endpoint: string) => number | "network"
  ) {
    const bodies = new Map<string, Uint8Array>()
    const headers = new Map<string, Headers>()
    const notifier = createPushNotifier({
      db: s.db,
      now: () => sentAt,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: (url, init) => {
        const endpoint = requestUrl(url)
        const result = respond(endpoint)
        if (result === "network")
          return Promise.reject(new Error("synthetic network failure"))
        bodies.set(endpoint, init?.body as Uint8Array)
        headers.set(endpoint, new Headers(init?.headers))
        return Promise.resolve(new Response(null, { status: result }))
      },
    })
    return { notifier, bodies, headers }
  }

  it("carries only a probe id and the send time", () => {
    expect(probePayload("probe-1", 42)).toBe(
      '{"v":1,"probe":"probe-1","sentAt":42}'
    )
    expect(() => probePayload("", 42)).toThrow("invalid probe")
    expect(() => probePayload("x".repeat(65), 42)).toThrow("invalid probe")
  })

  it.each([
    [{ outcome: "sent", status: 201 }, "sent.201"],
    [{ outcome: "gone", status: 410 }, "gone.410"],
    [{ outcome: "failed", status: 429 }, "failed.429"],
    [{ outcome: "failed", status: 503 }, "failed.503"],
    [{ outcome: "failed" }, "failed.error"],
    [{ outcome: "unavailable" }, "unavailable"],
    [{ outcome: "refused_egress" }, "refused_egress"],
  ] as const)(
    "names a send %j in the audit action as %s",
    (delivery, action) => {
      expect(deliveryAction(delivery)).toBe(action)
    }
  )

  it("sends each subscription its own encrypted probe and stores the push service's status", async () => {
    const { s, targets } = fixture(["ok", "gone", "limited", "down", "net"])
    const [ok, gone, limited, down, net] = targets
    if (
      ok === undefined ||
      gone === undefined ||
      limited === undefined ||
      down === undefined ||
      net === undefined
    )
      throw new Error("no subscriptions")
    const statuses = new Map<string, number | "network">([
      [ok.endpoint, 201],
      [gone.endpoint, 404],
      [limited.endpoint, 429],
      [down.endpoint, 503],
      [net.endpoint, "network"],
    ])
    const { notifier, bodies, headers } = notifierFor(
      s,
      (endpoint) => statuses.get(endpoint) ?? 500
    )
    try {
      const sends = await notifier.probe()
      const byTarget = new Map(sends.map((send) => [send.subscriptionId, send]))
      expect(byTarget.get(ok.id)).toMatchObject({
        outcome: "sent",
        status: 201,
      })
      expect(byTarget.get(gone.id)).toMatchObject({
        outcome: "gone",
        status: 404,
      })
      expect(byTarget.get(limited.id)).toMatchObject({
        outcome: "failed",
        status: 429,
      })
      expect(byTarget.get(down.id)).toMatchObject({
        outcome: "failed",
        status: 503,
      })
      expect(byTarget.get(net.id)?.outcome).toBe("failed")
      expect(byTarget.get(net.id)?.status).toBeUndefined()
      // Every probe has its own id, and the device decrypts exactly that id and the send time.
      expect(new Set(sends.map((send) => send.id)).size).toBe(5)
      const body = bodies.get(ok.endpoint)
      if (body === undefined) throw new Error("nothing was sent")
      expect(open(body, ok.receiver, ok.auth)).toBe(
        probePayload(byTarget.get(ok.id)?.id ?? "", sentAt)
      )
      // The probe measures delivery inside 60 seconds, so a later one is dropped, never replaced.
      expect(headers.get(ok.endpoint)?.get("ttl")).toBe("60")
      expect(headers.get(ok.endpoint)?.has("topic")).toBe(false)
      // The status survives in the hash-chained audit action, per subscription.
      expect(
        auditRows(s.db)
          .filter((row) => row.action.startsWith("push.probe_"))
          .map((row) => [row.action, row.target])
          .sort()
      ).toEqual(
        [
          ["push.probe_sent.201", ok.id],
          ["push.probe_gone.404", gone.id],
          ["push.probe_failed.429", limited.id],
          ["push.probe_failed.503", down.id],
          ["push.probe_failed.error", net.id],
        ].sort()
      )
      // A 404 removes the subscription, as for any other push.
      expect(pushSubscriptions(s.db).map((item) => item.id)).not.toContain(
        gone.id
      )
      // Only the 2xx send counts as accepted; the rest are not accepted.
      expect(pushReliability(s.db)).toMatchObject({
        accepted: 1,
        notAccepted: 4,
      })
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("sends nothing when nobody is subscribed", async () => {
    const s = setup()
    const { notifier, bodies } = notifierFor(s, () => 201)
    try {
      expect(await notifier.probe()).toEqual([])
      expect(bodies.size).toBe(0)
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("records an unavailable probe when the vault has no key", async () => {
    const s = setup()
    subscribeWithKeys(s, "nokey")
    const notifier = createPushNotifier({
      db: s.db,
      now: () => sentAt,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(undefined),
      fetch: () => Promise.reject(new Error("should not fetch without a key")),
    })
    try {
      const sends = await notifier.probe()
      expect(sends.map((send) => send.outcome)).toEqual(["unavailable"])
      expect(
        auditRows(s.db).filter((row) => row.action.startsWith("push.probe_"))
      ).toMatchObject([{ action: "push.probe_unavailable" }])
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("end to end: a late and a missing receipt are told apart from an on-time one", async () => {
    const { s, targets } = fixture(["a"])
    const target = targets[0]
    if (target === undefined) throw new Error("no subscription")
    let time = sentAt
    const notifier = createPushNotifier({
      db: s.db,
      now: () => time,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.resolve(privateKey()),
      fetch: () => Promise.resolve(new Response(null, { status: 201 })),
    })
    try {
      const ids: string[] = []
      for (let i = 0; i < 20; i++) {
        time = sentAt + i * 1_000
        ids.push(...(await notifier.probe()).map((send) => send.id))
      }
      expect(ids).toHaveLength(20)
      // Nothing uploaded yet: nothing can be called missing.
      expect(pushReliability(s.db)).toMatchObject({
        accepted: 20,
        awaitingUpload: 20,
        missing: 0,
        verdict: "insufficient",
      })
      // The device's clock runs 1 000 000 ms ahead; every probe arrived 2 s after its send.
      const deviceNow = sentAt + 600_000 + 1_000_000
      recordReceipts(
        s.db,
        {
          deviceNow,
          receipts: ids.map((probe, i) => ({
            probe,
            receivedAt: sentAt + i * 1_000 + 2_000 + 1_000_000,
          })),
        },
        sentAt + 600_000
      )
      expect(pushReliability(s.db)).toEqual({
        accepted: 20,
        onTime: 20,
        late: 0,
        missing: 0,
        awaitingUpload: 0,
        notAccepted: 0,
        maxLatencyMs: 2_000,
        verdict: "pass",
      })
    } finally {
      notifier.close()
      s.cleanup()
    }
  })
})
