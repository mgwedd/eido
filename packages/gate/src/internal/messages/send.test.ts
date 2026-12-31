import { describe, expect, test } from "vitest"
import type {
  GateMessagesAllowlist,
  Intent,
  MessagesMessage,
} from "@eido/schemas"
import { WriteRefusedError } from "../executor"
import type { WriteRequest } from "../executor"
import {
  SessionBridgeOutcomeUnknownError,
  SessionBridgeRefusal,
  SessionUnavailableError,
} from "../session-bridge/client"
import {
  answeringBridge,
  failingBridge,
} from "../session-bridge/fake-session-bridge.test-support"
import { sample } from "../test-fixtures"
import { MESSAGES_CONNECTOR, MESSAGES_SEND_DESTINATION } from "./destinations"
import {
  CHAT_A,
  CHAT_C,
  CONVERSATIONS,
  fakeMessagesReader,
  writtenTo,
} from "./fake-messages-reader.test-support"
import {
  MESSAGES_WRITER,
  SENT_AT_SKEW_MS,
  createMessagesTransport,
  readBackText,
} from "./send"

const TEXT = "On my way, back at six."
/** When every send here starts. */
const START = Date.parse("2026-11-30T09:05:00.000Z")
const OK = { ok: true, result: { stdoutBase64: "" } }

function intent(args: Record<string, unknown> = {}): Intent {
  return sample("messages.send", {
    conversation: CHAT_A,
    to: "ada@example.invalid",
    service: "iMessage",
    text: TEXT,
    ...args,
  })
}

function request(body: Intent = intent()): WriteRequest {
  return {
    connector: MESSAGES_CONNECTOR,
    operation: "send_message",
    url: MESSAGES_SEND_DESTINATION,
    method: "POST",
    body: JSON.stringify(body),
    idempotencyKey: "idem-send-1",
    intentKind: "messages.send",
  }
}

function own(
  rowid: number,
  text: string,
  delivery: "sent" | "failed" | undefined
): MessagesMessage {
  return {
    rowid,
    guid: `own-${String(rowid)}`,
    chat: CHAT_A,
    service: "iMessage",
    fromMe: true,
    sentAt: new Date(START).toISOString(),
    content: { kind: "text", text },
    attachments: [],
    ...(delivery === undefined ? {} : { delivery }),
  }
}

/** A clock that moves only when the transport sleeps, so a read-back window is deterministic. */
function clock() {
  let at = START
  return {
    now: () => at,
    sleep: (ms: number) => {
      at += ms
      return Promise.resolve()
    },
  }
}

describe("readBackText", () => {
  test("trims and drops the characters the reader drops", () => {
    expect(readBackText("  hi ￼there�\n")).toBe("hi there")
  })

  test("reads line ends and composed characters the same either way", () => {
    expect(readBackText("caf\u00e9\r\nat six\rok")).toBe(
      readBackText("cafe\u0301\nat six\nok")
    )
    // Emoji with joiners and skin tones are kept as they are.
    expect(readBackText("👩🏽‍🚀 ❤️")).toBe("👩🏽‍🚀 ❤️")
  })
})

describe("MESSAGES_WRITER", () => {
  test("posts the intent itself to the messages destination and has no undo", () => {
    const sent = intent()
    expect(MESSAGES_WRITER.buildRequest(sent)).toEqual({
      method: "POST",
      url: MESSAGES_SEND_DESTINATION,
      body: sent,
    })
    expect(MESSAGES_WRITER.inverse(sent, { delivered: true })).toBeNull()
    expect(MESSAGES_WRITER.channel).toBe("messages")
  })
})

describe("the messages transport", () => {
  test("hands the exact recipient, service and text to the bridge with the idempotency key, then reports the sent message", async () => {
    const bridge = answeringBridge(OK)
    let tails = 0
    const reader = fakeMessagesReader({
      tail: () => {
        tails += 1
        // The first tail is the baseline; later ones show the new message.
        return tails === 1
          ? [own(7, "older", "sent")]
          : [own(7, "older", "sent"), own(8, TEXT, "sent")]
      },
    })
    const transport = createMessagesTransport({
      bridge,
      reader,
      allowlist: () => ({ conversations: [CHAT_A] }),
      ...clock(),
    })
    await expect(transport(request())).resolves.toEqual({
      upstreamRef: "own-8",
      result: { delivered: true, service: "iMessage" },
    })
    expect(bridge.requests).toEqual([
      {
        op: "messages_send",
        to: "ada@example.invalid",
        service: "iMessage",
        text: TEXT,
        idempotencyKey: "idem-send-1",
      },
    ])
  })

  test("the result carries no message text, because the executor audits it", async () => {
    let tails = 0
    const transport = createMessagesTransport({
      bridge: answeringBridge(OK),
      reader: fakeMessagesReader({
        tail: () => (++tails === 1 ? [] : [own(1, TEXT, "sent")]),
      }),
      allowlist: () => ({ conversations: [CHAT_A] }),
      ...clock(),
    })
    const outcome = await transport(request())
    expect(JSON.stringify(outcome)).not.toContain(TEXT)
  })

  test("a message that was already there before the send is not mistaken for it", async () => {
    const time = clock()
    const bridge = answeringBridge(OK)
    const transport = createMessagesTransport({
      bridge,
      // The same text is already in the chat at rowid 5: the baseline excludes it.
      reader: fakeMessagesReader({ tail: () => [own(5, TEXT, "sent")] }),
      allowlist: () => ({ conversations: [CHAT_A] }),
      confirmTimeoutMs: 2000,
      confirmPollMs: 500,
      ...time,
    })
    await expect(transport(request())).rejects.toBeInstanceOf(
      SessionBridgeOutcomeUnknownError
    )
  })

  test("a message Messages marked failed is a failed send, not a sent one", async () => {
    let tails = 0
    const transport = createMessagesTransport({
      bridge: answeringBridge(OK),
      reader: fakeMessagesReader({
        tail: () => (++tails === 1 ? [] : [own(2, TEXT, "failed")]),
      }),
      allowlist: () => ({ conversations: [CHAT_A] }),
      ...clock(),
    })
    await expect(transport(request())).rejects.toMatchObject({
      name: "WriteRefusedError",
      code: "undelivered",
    })
  })

  test("waits through a pending message until it is sent", async () => {
    const time = clock()
    let tails = 0
    const transport = createMessagesTransport({
      bridge: answeringBridge(OK),
      reader: fakeMessagesReader({
        tail: () => {
          tails += 1
          if (tails === 1) return []
          return [own(3, TEXT, tails < 4 ? undefined : "sent")]
        },
      }),
      allowlist: () => ({ conversations: [CHAT_A] }),
      ...time,
    })
    await expect(transport(request())).resolves.toMatchObject({
      upstreamRef: "own-3",
    })
    expect(tails).toBe(4)
  })

  test("a message that never shows as sent is an unknown outcome, never a success", async () => {
    const time = clock()
    const transport = createMessagesTransport({
      bridge: answeringBridge(OK),
      reader: fakeMessagesReader({ tail: () => [] }),
      allowlist: () => ({ conversations: [CHAT_A] }),
      confirmTimeoutMs: 1000,
      confirmPollMs: 250,
      ...time,
    })
    await expect(transport(request())).rejects.toBeInstanceOf(
      SessionBridgeOutcomeUnknownError
    )
    expect(time.now()).toBeGreaterThanOrEqual(START + 1000)
  })

  test("a reader that fails during the read-back is an unknown outcome, not a failure to send", async () => {
    const time = clock()
    let tails = 0
    const transport = createMessagesTransport({
      bridge: answeringBridge(OK),
      reader: fakeMessagesReader({
        tail: () => {
          if (++tails === 1) return []
          throw new Error("reader gone")
        },
      }),
      allowlist: () => ({ conversations: [CHAT_A] }),
      confirmTimeoutMs: 1000,
      confirmPollMs: 250,
      ...time,
    })
    await expect(transport(request())).rejects.toBeInstanceOf(
      SessionBridgeOutcomeUnknownError
    )
  })

  test("refuses a conversation off the signed allowlist and sends nothing", async () => {
    const bridge = answeringBridge(OK)
    const transport = createMessagesTransport({
      bridge,
      reader: fakeMessagesReader(),
      allowlist: () => ({ conversations: [] }),
    })
    await expect(transport(request())).rejects.toMatchObject({
      code: "conversation_not_allowed",
    })
    expect(bridge.requests).toEqual([])
  })

  test("an allowlist that cannot be verified counts as not allowed", async () => {
    const bridge = answeringBridge(OK)
    const transport = createMessagesTransport({
      bridge,
      reader: fakeMessagesReader(),
      allowlist: () => {
        throw new Error("signature does not verify")
      },
    })
    await expect(transport(request())).rejects.toMatchObject({
      code: "conversation_not_allowed",
    })
    expect(bridge.requests).toEqual([])
  })

  test("refuses when the participants changed since approval and sends nothing", async () => {
    const bridge = answeringBridge(OK)
    const transport = createMessagesTransport({
      bridge,
      reader: fakeMessagesReader({
        conversations: () =>
          CONVERSATIONS.map((entry) =>
            entry.guid === CHAT_A
              ? { ...entry, participants: ["eve@example.invalid"] }
              : entry
          ),
      }),
      allowlist: () => ({ conversations: [CHAT_A] }),
    })
    await expect(transport(request())).rejects.toMatchObject({
      code: "participants_changed",
    })
    expect(bridge.requests).toEqual([])
  })

  test("refuses a group conversation at execution even when it is on the allowlist", async () => {
    const bridge = answeringBridge(OK)
    const transport = createMessagesTransport({
      bridge,
      reader: fakeMessagesReader(),
      allowlist: () => ({ conversations: [CHAT_C] }),
    })
    await expect(
      transport(request(intent({ conversation: CHAT_C })))
    ).rejects.toMatchObject({ code: "conversation_not_direct" })
    expect(bridge.requests).toEqual([])
  })

  test("a reader that cannot answer means nothing was sent and the approval stays usable", async () => {
    const bridge = answeringBridge(OK)
    const transport = createMessagesTransport({
      bridge,
      reader: fakeMessagesReader({
        conversations: () => {
          throw new Error("reader down")
        },
      }),
      allowlist: () => ({ conversations: [CHAT_A] }),
    })
    await expect(transport(request())).rejects.toBeInstanceOf(
      SessionUnavailableError
    )
    expect(bridge.requests).toEqual([])
  })

  test("a reader that fails on the baseline tail also means nothing was sent", async () => {
    const bridge = answeringBridge(OK)
    const transport = createMessagesTransport({
      bridge,
      reader: fakeMessagesReader({
        tail: () => {
          throw new Error("reader down")
        },
      }),
      allowlist: () => ({ conversations: [CHAT_A] }),
    })
    await expect(transport(request())).rejects.toBeInstanceOf(
      SessionUnavailableError
    )
    expect(bridge.requests).toEqual([])
  })

  test("without the bridge or the reader nothing is sent", async () => {
    const noBridge = createMessagesTransport({
      bridge: undefined,
      reader: fakeMessagesReader(),
      allowlist: () => ({ conversations: [CHAT_A] }),
    })
    await expect(noBridge(request())).rejects.toBeInstanceOf(
      SessionUnavailableError
    )
    const noReader = createMessagesTransport({
      bridge: answeringBridge(OK),
      reader: undefined,
      allowlist: () => ({ conversations: [CHAT_A] }),
    })
    await expect(noReader(request())).rejects.toBeInstanceOf(
      SessionUnavailableError
    )
  })

  test.each([
    "automation_denied",
    "unknown_script",
    "invalid_request",
    "unknown_op",
  ] as const)("a bridge refusal of %s is a refused send", async (code) => {
    const transport = createMessagesTransport({
      bridge: failingBridge(new SessionBridgeRefusal(code)),
      reader: fakeMessagesReader(),
      allowlist: () => ({ conversations: [CHAT_A] }),
    })
    await expect(transport(request())).rejects.toEqual(
      new WriteRefusedError(code)
    )
  })

  test("a bridge that stopped the script after it started is an unknown outcome", async () => {
    const transport = createMessagesTransport({
      bridge: failingBridge(new SessionBridgeRefusal("timeout")),
      reader: fakeMessagesReader(),
      allowlist: () => ({ conversations: [CHAT_A] }),
    })
    await expect(transport(request())).rejects.toBeInstanceOf(
      SessionBridgeOutcomeUnknownError
    )
  })

  test("any other bridge error is passed on unchanged", async () => {
    const failure = new SessionUnavailableError("socket gone")
    const transport = createMessagesTransport({
      bridge: failingBridge(failure),
      reader: fakeMessagesReader(),
      allowlist: () => ({ conversations: [CHAT_A] }),
    })
    await expect(transport(request())).rejects.toBe(failure)
  })

  test("refuses a request for another connector and an intent that is not a message send", async () => {
    const transport = createMessagesTransport({
      bridge: answeringBridge(OK),
      reader: fakeMessagesReader(),
      allowlist: () => ({ conversations: [CHAT_A] }),
    })
    await expect(
      transport({ ...request(), connector: "things" })
    ).rejects.toThrow('unsupported connector "things"')
    await expect(transport(request(sample("things.add_todo")))).rejects.toThrow(
      "invalid messages.send intent"
    )
  })

  /**
   * A chat.db that shows `after(sent, look)` once the script ran, and nothing before. `look` counts
   * the read-backs from 1.
   */
  function sending(
    after: (sent: number, look: number) => MessagesMessage[],
    answers: { allowlist?: () => GateMessagesAllowlist } = {}
  ) {
    let sent = 0
    let looks = 0
    const time = clock()
    const texts: string[] = []
    const reader = fakeMessagesReader({
      tail: () => (sent === 0 ? [] : after(sent, ++looks)),
      conversations: () => writtenTo(CHAT_A),
    })
    const transport = createMessagesTransport({
      bridge: undefined,
      direct: ({ text }) => {
        sent += 1
        texts.push(text)
        return Promise.resolve()
      },
      reader,
      allowlist: () => ({ conversations: [CHAT_A] }),
      confirmTimeoutMs: 1000,
      confirmPollMs: 250,
      ...time,
      ...answers,
    })
    return { transport, reader, texts }
  }

  const redacted = (
    rowid: number,
    delivery: "sent" | "failed" | undefined
  ): MessagesMessage => ({
    ...own(rowid, "x", delivery),
    content: { kind: "redacted", reason: "verification-code" },
  })
  const CODE = "The gate code is 4821"

  describe("a text that holds a code, which never reads back", () => {
    test("is confirmed by the one own message after it", async () => {
      const { transport } = sending(() => [redacted(9, "sent")])
      await expect(
        transport(request(intent({ text: CODE })))
      ).resolves.toMatchObject({ upstreamRef: "own-9" })
      const failed = sending(() => [redacted(9, "failed")])
      await expect(
        failed.transport(request(intent({ text: CODE })))
      ).rejects.toMatchObject({ code: "undelivered" })
    })

    test.each<[string, string, MessagesMessage[]]>([
      [
        "another own message is there too",
        CODE,
        [redacted(9, "sent"), own(10, "Something else", "sent")],
      ],
      ["the one own message is another text", CODE, [own(9, "Hello", "sent")]],
      [
        "the withheld message is the other person's",
        CODE,
        [{ ...redacted(9, undefined), fromMe: false }],
      ],
      [
        "the approved text holds nothing the reader withholds",
        "On my way",
        [redacted(9, "sent")],
      ],
    ])("stays unknown when %s", async (_name, text, shown) => {
      const { transport } = sending(() => shown)
      await expect(transport(request(intent({ text })))).rejects.toBeInstanceOf(
        SessionBridgeOutcomeUnknownError
      )
    })
  })

  describe("a different message is never taken for the send", () => {
    test.each(["sent", "failed"] as const)(
      "another withheld message, %s, shows before the real one",
      async (delivery) => {
        const { transport } = sending((_sent, look) =>
          look === 1
            ? [redacted(9, delivery)]
            : [redacted(10, "sent"), redacted(9, delivery)]
        )
        await expect(
          transport(request(intent({ text: CODE })))
        ).rejects.toBeInstanceOf(SessionBridgeOutcomeUnknownError)
      }
    )

    test("another withheld message is on its way before it is sent, and then the real one shows", async () => {
      const { transport } = sending((_sent, look) =>
        look < 3
          ? [redacted(9, look === 1 ? undefined : "sent")]
          : [redacted(10, "failed"), redacted(9, "sent")]
      )
      await expect(
        transport(request(intent({ text: CODE })))
      ).rejects.toBeInstanceOf(SessionBridgeOutcomeUnknownError)
    })

    test("a withheld message seen only at the last look proves nothing", async () => {
      const { transport } = sending((_sent, look) =>
        look < 5 ? [] : [redacted(9, "sent")]
      )
      await expect(
        transport(request(intent({ text: CODE })))
      ).rejects.toBeInstanceOf(SessionBridgeOutcomeUnknownError)
    })

    const before = (message: MessagesMessage, ms: number): MessagesMessage => ({
      ...message,
      sentAt: new Date(START - ms).toISOString(),
    })

    test.each<[string, string, MessagesMessage]>([
      ["the same text", TEXT, own(9, TEXT, "sent")],
      ["the same text that failed", TEXT, own(9, TEXT, "failed")],
      ["a withheld one", CODE, redacted(9, "sent")],
    ])("an old copy that syncs in now: %s", async (_name, text, copy) => {
      const { transport } = sending(() => [before(copy, SENT_AT_SKEW_MS + 1)])
      await expect(transport(request(intent({ text })))).rejects.toBeInstanceOf(
        SessionBridgeOutcomeUnknownError
      )
    })

    test("an old copy does not hide the real message, however it ended", async () => {
      const { transport } = sending(() => [
        own(10, TEXT, "sent"),
        before(own(9, TEXT, "failed"), 60_000),
      ])
      await expect(transport(request())).resolves.toMatchObject({
        upstreamRef: "own-10",
      })
    })

    test("a clock a little behind the gate's still finds the message", async () => {
      const { transport } = sending(() => [
        before(own(9, TEXT, "sent"), SENT_AT_SKEW_MS),
      ])
      await expect(transport(request())).resolves.toMatchObject({
        upstreamRef: "own-9",
      })
    })
  })

  describe("two copies of one text", () => {
    test("two sends at once in one conversation run in turn and find each their own", async () => {
      const { transport, texts } = sending((sent) =>
        Array.from({ length: sent }, (_, i) =>
          own(20 + i, TEXT, i === 0 ? "sent" : "failed")
        )
      )
      const [first, second] = await Promise.allSettled([
        transport(request()),
        transport({ ...request(), idempotencyKey: "idem-send-2" }),
      ])
      expect(texts).toEqual([TEXT, TEXT])
      expect(first).toMatchObject({
        status: "fulfilled",
        value: { upstreamRef: "own-20" },
      })
      // The second was not delivered, and is not reported by the first one's row.
      expect(second).toMatchObject({
        status: "rejected",
        reason: { code: "undelivered" },
      })
    })

    test("a send that is refused does not hold up the next one", async () => {
      let open = false
      const { transport } = sending(() => [own(20, TEXT, "sent")], {
        allowlist: () => ({ conversations: open ? [CHAT_A] : [] }),
      })
      const refused = transport(request())
      await expect(refused).rejects.toMatchObject({
        code: "conversation_not_allowed",
      })
      open = true
      await expect(transport(request())).resolves.toMatchObject({
        upstreamRef: "own-20",
      })
    })

    test("with a second copy that ended otherwise, the outcome is unknown", async () => {
      const both = (first: "sent" | "failed", second: "sent" | "failed") =>
        sending(() => [own(21, TEXT, second), own(20, TEXT, first)]).transport(
          request()
        )
      await expect(both("sent", "failed")).rejects.toBeInstanceOf(
        SessionBridgeOutcomeUnknownError
      )
      await expect(both("sent", "sent")).resolves.toMatchObject({
        upstreamRef: "own-20",
      })
    })
  })

  test("reports the service Messages used, which can differ from the approved one", async () => {
    const { transport } = sending(() => [
      { ...own(9, TEXT, "sent"), service: "SMS" },
    ])
    await expect(transport(request())).resolves.toMatchObject({
      result: { delivered: true, service: "SMS" },
    })
  })

  test("sends a long text with emoji whole and finds it again", async () => {
    const long = `${"👩🏽‍🚀 é\r\n".repeat(1500)}end`
    const { transport, texts } = sending(() => [
      own(9, long.replaceAll("\r\n", "\n"), "sent"),
    ])
    await expect(
      transport(request(intent({ text: long })))
    ).resolves.toMatchObject({ upstreamRef: "own-9" })
    expect(texts).toEqual([long])
  })

  test("the written-to rule opens a send, and is checked on a fresh list each time", async () => {
    const rule = { conversations: [], everyoneWrittenTo: true as const }
    const { transport, reader } = sending((sent) => [own(sent, TEXT, "sent")], {
      allowlist: () => rule,
    })
    await transport(request())
    await transport(request())
    expect(
      reader.calls.filter((call) => call.op === "conversations")
    ).toHaveLength(2)
    const closed = sending(() => [], {
      allowlist: () => ({ ...rule, except: [CHAT_A] }),
    })
    await expect(closed.transport(request())).rejects.toMatchObject({
      code: "conversation_not_allowed",
    })
    // The choice alone closes it, so the reader is not asked about it.
    expect(closed.reader.calls).toEqual([])
  })

  test("a conversation closed while the reader answers is not sent to", async () => {
    let looks = 0
    const { transport, texts } = sending(() => [], {
      allowlist: () => ({ conversations: ++looks < 3 ? [CHAT_A] : [] }),
    })
    await expect(transport(request())).rejects.toMatchObject({
      code: "conversation_not_allowed",
    })
    expect(texts).toEqual([])
  })
})
