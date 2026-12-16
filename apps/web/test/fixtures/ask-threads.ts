import type {
  CoreApiAskResponse,
  CoreApiConversationGet,
  CoreApiConversationList,
} from "@eido/schemas"

type Listed = CoreApiConversationList["conversations"][number]

/** The Main thread: core stores it under "ask" and binds it to no collection. */
export const mainListed: Listed = {
  id: "ask",
  createdAt: "2030-10-01T08:00:00Z",
  lastActivityAt: "2030-10-20T08:00:00Z",
  collectionId: null,
  title: null,
  archived: false,
  documentCount: null,
}

export const rentalListed: Listed = {
  id: "conv-rental",
  createdAt: "2030-10-10T08:00:00Z",
  lastActivityAt: "2030-10-16T08:00:00Z",
  collectionId: "col-rental",
  title: "Rental taxes",
  archived: false,
  documentCount: 14,
}

export const archivedListed: Listed = {
  id: "conv-old",
  createdAt: "2029-02-01T08:00:00Z",
  lastActivityAt: "2029-03-02T08:00:00Z",
  collectionId: "col-old",
  title: "Old lease",
  archived: true,
  documentCount: 1,
}

export function listOf(...conversations: Listed[]): CoreApiConversationList {
  return { conversations, nextOffset: null }
}

export function storedConversation(
  id: string,
  turns: readonly [string, string][]
): CoreApiConversationGet {
  return {
    id,
    conversationId: id,
    digest: null,
    turns: turns.map(([role, text], index) => ({
      id: `${id}-turn-${String(index + 1)}`,
      role: role === "user" ? "user" : "assistant",
      text,
      at: "2030-10-16T08:00:00Z",
      sources: [],
      digested: false,
    })),
  }
}

/** A search over a bound thread that found nothing in its 14 documents. */
export const noMatchRental: CoreApiAskResponse = {
  status: "no_match",
  answer:
    'No match found for "Example Roofing" in this collection\'s 14 documents.',
  citations: [],
  coverage: {
    searched: 14,
    matched: 0,
    readInFull: 0,
    label: "read 0 of 0 matching messages in full",
  },
  facts: { matchCount: 0 },
  figures: [
    { key: "searched", value: 14, location: "/coverage/searched" },
    { key: "matched", value: 0, location: "/coverage/matched" },
    { key: "readInFull", value: 0, location: "/coverage/readInFull" },
  ],
  followUps: [],
  droppedTags: [],
  possiblyTruncated: false,
}
