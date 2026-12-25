import { shownTime } from "../context/owners-time"
import type { Turn } from "../conversation/types"
import { estimateTokens } from "../inference/budget"
import {
  ESTIMATE_BOUNDARY,
  fence,
  plainContent,
  toMaterial,
} from "../inference/fence"
import type { PromptPart } from "../inference/fence"

// The conversation window of a local Ask prompt (the router and chat). Owner turns are plain
// text; assistant and summary turns are model output and go in fenced blocks. An assistant turn
// carries the route Ask took, so a follow-up can be read against what the last reply was.

function turnParts(turn: Turn, timezone: string): PromptPart[] {
  const at = shownTime(turn.at, timezone)
  if (turn.role === "user") return [`[user ${at}] ${turn.text}\n`]
  const route = turn.route === undefined ? "" : ` route=${turn.route}`
  return [
    `[${turn.role} ${at}${route}]\n`,
    fence(
      toMaterial(turn.text, {
        source: turn.role === "summary" ? "summary" : "assistant",
      })
    ),
    "\n",
  ]
}

/**
 * The most recent turns whose parts fit `budget` tokens, oldest first, under a header. Empty when
 * not even the newest turn fits. Each turn carries its time on the clock of `timezone`, the owner's.
 */
export function windowParts(
  turns: readonly Turn[],
  budget: number,
  charsPerToken: number,
  timezone: string
): PromptPart[] {
  const header = "Conversation so far:\n"
  let used = estimateTokens(header, charsPerToken)
  const kept: PromptPart[][] = []
  for (const turn of [...turns].reverse()) {
    const parts = turnParts(turn, timezone)
    const cost = estimateTokens(
      plainContent(parts, ESTIMATE_BOUNDARY),
      charsPerToken
    )
    if (used + cost > budget) break
    used += cost
    kept.unshift(parts)
  }
  return kept.length === 0 ? [] : [header, ...kept.flat(), "\n"]
}
