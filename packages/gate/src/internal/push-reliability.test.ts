import { createECDH, randomBytes } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  MISSING_AFTER_MS,
  ON_TIME_MS,
  pushReliability,
  recordProbe,
  recordReceipts,
} from "./push-reliability"
import {
  preparePushRegistration,
  registerPushSubscription,
} from "./push-subscriptions"
import { controlAuthorization, setup } from "./test-fixtures"

const SENT = 1_000_000

function measurement() {
  const s = setup()
  const receiver = createECDH("prime256v1")
  receiver.generateKeys()
  const subscription = {
    endpoint: "https://web.push.apple.com/send/measure",
    p256dh: receiver
      .getPublicKey(undefined, "uncompressed")
      .toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  }
  const subscriptionId = registerPushSubscription(
    s.db,
    subscription,
    controlAuthorization(s.db, preparePushRegistration(s.db, subscription))
  )
  let n = 0
  function send(status: number | null = 201, sentAt = SENT): string {
    const id = `probe-${n++}`
    recordProbe(s.db, {
      id,
      subscriptionId,
      sentAt,
      outcome: status === null ? "failed" : status < 300 ? "sent" : "failed",
      status: status ?? undefined,
    })
    return id
  }
  return { ...s, send }
}

/** Uploads receipts whose device clock agrees with the gate's, at `at`. */
function upload(
  m: ReturnType<typeof measurement>,
  receipts: { probe: string; receivedAt: number }[],
  at: number
): void {
  recordReceipts(m.db, { deviceNow: at, receipts }, at)
}

describe("push reliability verdict (#40)", () => {
  it("is insufficient with no sends at all", () => {
    const m = measurement()
    try {
      expect(pushReliability(m.db)).toEqual({
        accepted: 0,
        onTime: 0,
        late: 0,
        missing: 0,
        awaitingUpload: 0,
        notAccepted: 0,
        maxLatencyMs: undefined,
        verdict: "insufficient",
      })
    } finally {
      m.cleanup()
    }
  })

  it("passes at 20 sends all on time", () => {
    const m = measurement()
    try {
      const ids = Array.from({ length: 20 }, () => m.send())
      upload(
        m,
        ids.map((probe) => ({ probe, receivedAt: SENT + 3_000 })),
        SENT + MISSING_AFTER_MS
      )
      expect(pushReliability(m.db)).toMatchObject({
        accepted: 20,
        onTime: 20,
        maxLatencyMs: 3_000,
        verdict: "pass",
      })
    } finally {
      m.cleanup()
    }
  })

  it("stays insufficient at 19 sends, however well they arrived", () => {
    const m = measurement()
    try {
      const ids = Array.from({ length: 19 }, () => m.send())
      upload(
        m,
        ids.map((probe) => ({ probe, receivedAt: SENT + 1_000 })),
        SENT + MISSING_AFTER_MS
      )
      expect(pushReliability(m.db).verdict).toBe("insufficient")
    } finally {
      m.cleanup()
    }
  })

  it("passes at exactly 95% on time and fails just under it", () => {
    const at95 = measurement()
    const under = measurement()
    try {
      for (const [m, late] of [
        [at95, 1],
        [under, 2],
      ] as const) {
        const ids = Array.from({ length: 20 }, () => m.send())
        upload(
          m,
          ids.map((probe, i) => ({
            probe,
            receivedAt: SENT + (i < late ? ON_TIME_MS + 1 : ON_TIME_MS),
          })),
          SENT + MISSING_AFTER_MS
        )
      }
      expect(pushReliability(at95.db)).toMatchObject({
        onTime: 19,
        late: 1,
        verdict: "pass",
      })
      expect(pushReliability(under.db)).toMatchObject({
        onTime: 18,
        late: 2,
        verdict: "fail",
      })
    } finally {
      at95.cleanup()
      under.cleanup()
    }
  })

  it("fails on one accepted send that never arrives, even among few sends", () => {
    const m = measurement()
    try {
      const seen = m.send()
      m.send()
      upload(
        m,
        [{ probe: seen, receivedAt: SENT + 500 }],
        SENT + MISSING_AFTER_MS
      )
      expect(pushReliability(m.db)).toMatchObject({
        accepted: 2,
        onTime: 1,
        missing: 1,
        verdict: "fail",
      })
    } finally {
      m.cleanup()
    }
  })

  it("does not call a send missing before a device upload could have carried its receipt", () => {
    const m = measurement()
    try {
      m.send()
      upload(m, [], SENT + MISSING_AFTER_MS - 1)
      expect(pushReliability(m.db)).toMatchObject({
        missing: 0,
        awaitingUpload: 1,
      })
      upload(m, [], SENT + MISSING_AFTER_MS)
      expect(pushReliability(m.db)).toMatchObject({
        missing: 1,
        awaitingUpload: 0,
      })
    } finally {
      m.cleanup()
    }
  })

  it("holds back a pass while any send awaits an upload", () => {
    const m = measurement()
    try {
      const ids = Array.from({ length: 20 }, () => m.send())
      m.send(201, SENT + 10 * MISSING_AFTER_MS)
      upload(
        m,
        ids.map((probe) => ({ probe, receivedAt: SENT + 1_000 })),
        SENT + 5 * MISSING_AFTER_MS
      )
      expect(pushReliability(m.db)).toMatchObject({
        accepted: 21,
        awaitingUpload: 1,
        verdict: "insufficient",
      })
    } finally {
      m.cleanup()
    }
  })

  it("counts a refused, rate-limited or unanswered send as not accepted, never as missing", () => {
    const m = measurement()
    try {
      m.send(404)
      m.send(429)
      m.send(503)
      m.send(null)
      upload(m, [], SENT + 10 * MISSING_AFTER_MS)
      expect(pushReliability(m.db)).toMatchObject({
        accepted: 0,
        notAccepted: 4,
        missing: 0,
      })
    } finally {
      m.cleanup()
    }
  })
})

describe("push receipts (#40)", () => {
  it("moves the device's receipt time onto the gate's clock by the offset at upload", () => {
    const m = measurement()
    try {
      const id = m.send()
      // The device clock is 40 000 ms ahead of the gate's. It logged 52 000 ms after the send on
      // its own clock, which is 12 000 ms on the gate's.
      recordReceipts(
        m.db,
        {
          deviceNow: SENT + 100_000 + 40_000,
          receipts: [{ probe: id, receivedAt: SENT + 52_000 }],
        },
        SENT + 100_000
      )
      expect(pushReliability(m.db).maxLatencyMs).toBe(12_000)
    } finally {
      m.cleanup()
    }
  })

  it("keeps the first receipt for a probe and ignores receipts for unknown probes", () => {
    const m = measurement()
    try {
      const id = m.send()
      upload(
        m,
        [
          { probe: id, receivedAt: SENT + 4_000 },
          { probe: "never-sent", receivedAt: SENT },
        ],
        SENT + 10_000
      )
      upload(m, [{ probe: id, receivedAt: SENT + 50_000 }], SENT + 60_000)
      expect(pushReliability(m.db)).toMatchObject({
        accepted: 1,
        onTime: 1,
        late: 0,
        maxLatencyMs: 4_000,
      })
    } finally {
      m.cleanup()
    }
  })
})
