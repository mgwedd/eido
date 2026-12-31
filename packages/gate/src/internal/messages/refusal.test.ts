import { describe, expect, test } from "vitest"
import type { MessagesConversation } from "@eido/schemas"
import {
  CHAT_A,
  CHAT_B,
  CHAT_C,
  CONVERSATIONS,
  writtenTo,
} from "./fake-messages-reader.test-support"
import { messagesSendRefusal } from "./refusal"

const direct = CONVERSATIONS.find((entry) => entry.guid === CHAT_A)!

const PICKED = { conversations: [CHAT_A, CHAT_B, CHAT_C] }
const ARGS = {
  conversation: CHAT_A,
  to: "ada@example.invalid",
  service: "iMessage",
  text: "On my way.",
} as const

describe("messagesSendRefusal", () => {
  test("lets a send to the approved direct conversation go ahead", () => {
    expect(messagesSendRefusal(ARGS, PICKED, CONVERSATIONS)).toBeUndefined()
  })

  test("refuses a conversation the reader does not list", () => {
    expect(
      messagesSendRefusal(
        { ...ARGS, conversation: "iMessage;-;gone" },
        { conversations: ["iMessage;-;gone"] },
        CONVERSATIONS
      )
    ).toBe("conversation_not_found")
  })

  test("refuses a group conversation, even when the recipient is a member", () => {
    expect(
      messagesSendRefusal(
        { ...ARGS, conversation: CHAT_C },
        PICKED,
        CONVERSATIONS
      )
    ).toBe("conversation_not_direct")
  })

  test("refuses when the only participant is no longer the approved recipient", () => {
    const moved: MessagesConversation = {
      ...direct,
      participants: ["eve@example.invalid"],
    }
    expect(messagesSendRefusal(ARGS, PICKED, [moved])).toBe(
      "participants_changed"
    )
  })

  test("refuses when the participant set grew past the approved recipient", () => {
    const grown: MessagesConversation = {
      ...direct,
      participants: ["ada@example.invalid", "eve@example.invalid"],
    }
    expect(messagesSendRefusal(ARGS, PICKED, [grown])).toBe(
      "participants_changed"
    )
  })

  test("refuses a conversation with no participants", () => {
    expect(
      messagesSendRefusal(ARGS, PICKED, [{ ...direct, participants: [] }])
    ).toBe("participants_changed")
  })

  test("the service the chat names does not matter: the handle and the approved service decide", () => {
    for (const service of ["SMS", "RCS", "other"] as const)
      expect(
        messagesSendRefusal(ARGS, PICKED, [{ ...direct, service }])
      ).toBeUndefined()
    // It never lets a send reach another person.
    expect(
      messagesSendRefusal(ARGS, PICKED, [
        { ...direct, service: "SMS", participants: ["eve@example.invalid"] },
      ])
    ).toBe("participants_changed")
  })

  test("refuses a closed conversation before it says anything else about it", () => {
    expect(
      messagesSendRefusal(ARGS, { conversations: [CHAT_B] }, CONVERSATIONS)
    ).toBe("conversation_not_allowed")
    expect(messagesSendRefusal(ARGS, { conversations: [CHAT_B] }, [])).toBe(
      "conversation_not_allowed"
    )
  })

  test("the written-to rule opens a send only to a person the owner wrote to", () => {
    const rule = { conversations: [], everyoneWrittenTo: true as const }
    expect(messagesSendRefusal(ARGS, rule, writtenTo(CHAT_A))).toBeUndefined()
    expect(messagesSendRefusal(ARGS, rule, writtenTo(CHAT_B))).toBe(
      "conversation_not_allowed"
    )
    expect(
      messagesSendRefusal(
        ARGS,
        { ...rule, except: [CHAT_A] },
        writtenTo(CHAT_A)
      )
    ).toBe("conversation_not_allowed")
    // A group is not opened by the rule, though the owner wrote to it.
    expect(
      messagesSendRefusal(
        { ...ARGS, conversation: CHAT_C },
        rule,
        writtenTo(CHAT_C)
      )
    ).toBe("conversation_not_allowed")
  })
})
