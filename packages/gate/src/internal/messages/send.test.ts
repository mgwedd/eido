import { describe, expect, test } from "vitest"
import type { Intent, MessagesMessage } from "@eido/schemas"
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
import { MESSAGES_SEND_DESTINATION } from "./destinations"
import {
  CHAT_A,
  CHAT_C,
  CONVERSATIONS,
  fakeMessagesReader,
} from "./fake-messages-reader.test-support"
import { MESSAGES_CONNECTOR } from "./routes"
import { MESSAGES_WRITER, createMessagesTransport, readBackText } from "./send"

const TEXT = "On my way, back at six."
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
    sentAt: "2026-11-30T09:05:00.000Z",
    content: { kind: "text", text },
    attachments: [],
    ...(delivery === undefined ? {} : { delivery }),
  }
}

/** A clock that moves only when the transport sleeps, so a read-back window is deterministic. */
function clock() {
  let at = 0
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
      allowlist: () => [CHAT_A],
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
      allowlist: () => [CHAT_A],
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
      allowlist: () => [CHAT_A],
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
      allowlist: () => [CHAT_A],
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
      allowlist: () => [CHAT_A],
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
      allowlist: () => [CHAT_A],
      confirmTimeoutMs: 1000,
      confirmPollMs: 250,
      ...time,
    })
    await expect(transport(request())).rejects.toBeInstanceOf(
      SessionBridgeOutcomeUnknownError
    )
    expect(time.now()).toBeGreaterThanOrEqual(1000)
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
      allowlist: () => [CHAT_A],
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
      allowlist: () => [],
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
      allowlist: () => [CHAT_A],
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
      allowlist: () => [CHAT_C],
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
      allowlist: () => [CHAT_A],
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
      allowlist: () => [CHAT_A],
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
      allowlist: () => [CHAT_A],
    })
    await expect(noBridge(request())).rejects.toBeInstanceOf(
      SessionUnavailableError
    )
    const noReader = createMessagesTransport({
      bridge: answeringBridge(OK),
      reader: undefined,
      allowlist: () => [CHAT_A],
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
      allowlist: () => [CHAT_A],
    })
    await expect(transport(request())).rejects.toEqual(
      new WriteRefusedError(code)
    )
  })

  test("a bridge that stopped the script after it started is an unknown outcome", async () => {
    const transport = createMessagesTransport({
      bridge: failingBridge(new SessionBridgeRefusal("timeout")),
      reader: fakeMessagesReader(),
      allowlist: () => [CHAT_A],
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
      allowlist: () => [CHAT_A],
    })
    await expect(transport(request())).rejects.toBe(failure)
  })

  test("refuses a request for another connector and an intent that is not a message send", async () => {
    const transport = createMessagesTransport({
      bridge: answeringBridge(OK),
      reader: fakeMessagesReader(),
      allowlist: () => [CHAT_A],
    })
    await expect(
      transport({ ...request(), connector: "things" })
    ).rejects.toThrow('unsupported connector "things"')
    await expect(transport(request(sample("things.add_todo")))).rejects.toThrow(
      "invalid messages.send intent"
    )
  })
})
