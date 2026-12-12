import { describe, expect, test } from "vitest"
import type { MessagesConversation } from "@eido/schemas"
import {
  CHAT_A,
  CHAT_B,
  CHAT_C,
  CONVERSATIONS,
} from "./fake-messages-reader.test-support"
import { messagesSendRefusal } from "./refusal"

const direct = CONVERSATIONS.find((entry) => entry.guid === CHAT_A)!

const ARGS = {
  conversation: CHAT_A,
  to: "ada@example.invalid",
  service: "iMessage",
  text: "On my way.",
} as const

describe("messagesSendRefusal", () => {
  test("lets a send to the approved direct conversation go ahead", () => {
    expect(messagesSendRefusal(ARGS, CONVERSATIONS)).toBeUndefined()
  })

  test("refuses a conversation the reader does not list", () => {
    expect(
      messagesSendRefusal(
        { ...ARGS, conversation: "iMessage;-;gone" },
        CONVERSATIONS
      )
    ).toBe("conversation_not_found")
  })

  test("refuses a group conversation, even when the recipient is a member", () => {
    expect(
      messagesSendRefusal({ ...ARGS, conversation: CHAT_C }, CONVERSATIONS)
    ).toBe("conversation_not_direct")
  })

  test("refuses when the only participant is no longer the approved recipient", () => {
    const moved: MessagesConversation = {
      ...direct,
      participants: ["eve@example.invalid"],
    }
    expect(messagesSendRefusal(ARGS, [moved])).toBe("participants_changed")
  })

  test("refuses when the participant set grew past the approved recipient", () => {
    const grown: MessagesConversation = {
      ...direct,
      participants: ["ada@example.invalid", "eve@example.invalid"],
    }
    expect(messagesSendRefusal(ARGS, [grown])).toBe("participants_changed")
  })

  test("refuses a conversation with no participants", () => {
    expect(messagesSendRefusal(ARGS, [{ ...direct, participants: [] }])).toBe(
      "participants_changed"
    )
  })

  test("refuses when the conversation moved to another service", () => {
    expect(
      messagesSendRefusal(
        {
          ...ARGS,
          conversation: CHAT_B,
          to: "+15555550123",
          service: "iMessage",
        },
        CONVERSATIONS
      )
    ).toBe("service_changed")
  })
})
