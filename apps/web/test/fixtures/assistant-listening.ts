import type { GateAssistantListening } from "@eido/schemas"

type Conversation = GateAssistantListening["conversations"][number]

// Synthetic emails whose replies Claude hears. Names and addresses are invented. Imported by tests
// only.

export const plotConversation: Conversation = {
  id: "11111111-1111-4111-8111-111111111111",
  party: "claude",
  to: ["ada@example.com", "bea@example.com"],
  subject: "The plot in spring",
  see: 45,
  hide: ["numbers", "amounts"],
  byRules: false,
  since: "2026-12-20T17:00:00.000Z",
  until: "2027-01-19T17:00:00.000Z",
  lastReadAt: "2026-12-23T18:30:00.000Z",
}

export const quietConversation: Conversation = {
  id: "22222222-2222-4222-8222-222222222222",
  party: "claude",
  to: ["cy@example.org"],
  subject: "",
  see: 5,
  hide: [],
  byRules: true,
  since: "2026-12-19T17:00:00.000Z",
  until: "2027-01-18T17:00:00.000Z",
  lastReadAt: null,
}

export const listeningView = (
  over: Partial<GateAssistantListening> = {}
): GateAssistantListening => ({
  verified: true,
  conversations: [plotConversation, quietConversation],
  ...over,
})
