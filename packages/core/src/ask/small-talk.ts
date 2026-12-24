import type { ChatTopic } from "./types"

// Small talk that needs no routing call. The whole message has to be one of these phrases, so
// anything longer or different ("hi, any mail?", "thanks, now move the meeting") is routed by the
// model as before. A phrase belongs here only when it cannot be about the owner's data.

const PHRASES: Readonly<
  Record<
    Extract<ChatTopic, "greeting" | "thanks" | "capabilities">,
    readonly string[]
  >
> = {
  greeting: [
    "hi",
    "hi there",
    "hello",
    "hello there",
    "hey",
    "hey there",
    "good morning",
    "good afternoon",
    "good evening",
  ],
  thanks: [
    "thanks",
    "thanks a lot",
    "thanks so much",
    "many thanks",
    "thank you",
    "thank you so much",
    "thank you very much",
  ],
  capabilities: [
    "what can you do",
    "what can you do for me",
    "what can you help with",
    "what can you help me with",
    "how can you help",
    "how can you help me",
  ],
}

const TOPICS: ReadonlyMap<string, ChatTopic> = new Map(
  (["greeting", "thanks", "capabilities"] as const).flatMap((topic) =>
    PHRASES[topic].map((phrase): [string, ChatTopic] => [phrase, topic])
  )
)

/**
 * The topic of a message that is nothing but small talk, or null. Case, punctuation and the
 * assistant's name at the end are ignored; every other word counts.
 */
export function smallTalkTopic(message: string): ChatTopic | null {
  const words = message
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/ eido$/u, "")
  return TOPICS.get(words) ?? null
}
