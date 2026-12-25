import type { InferenceTaskKind } from "@eido/schemas"
import type { InferenceQueue } from "../inference/queue"
import { PROPOSE_SYSTEM_PROMPT } from "../propose/prompt"
import { ANSWER_SYSTEM } from "./ask"
import { CHAT_KIND, CHAT_SYSTEM } from "./chat"
import { ROUTE_SYSTEM } from "./route"
import { SETTINGS_SYSTEM } from "./settings"

/**
 * The fixed beginnings of an Ask turn's model calls: those of a plain question first, and last the
 * one longer than all the others together.
 */
const PREFIXES: readonly { kind: InferenceTaskKind; system: string }[] = [
  { kind: "ask.route", system: ROUTE_SYSTEM },
  { kind: "ask.answer", system: ANSWER_SYSTEM },
  { kind: CHAT_KIND, system: CHAT_SYSTEM },
  { kind: "ask.settings", system: SETTINGS_SYSTEM },
  { kind: "propose.intents", system: PROPOSE_SYSTEM_PROMPT },
]

/**
 * Has the local model read what every Ask turn begins with, so its prompt cache holds it before the
 * question. Nothing of the owner's is in it and the one token written is dropped. It is background
 * work: a question stops it. What the cache still holds costs next to nothing to read again.
 * `queue` is the local-only view.
 */
export async function warmAsk(queue: InferenceQueue): Promise<void> {
  for (const { kind, system } of PREFIXES)
    await queue.run("background", (client) =>
      client.complete({
        kind,
        system,
        messages: [{ role: "user", content: "." }],
        maxTokens: 1,
        temperature: 0,
      })
    )
}
