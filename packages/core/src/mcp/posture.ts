import { type PromptPart } from "../inference/fence"
import type { ToolConfig, ToolDefinition } from "./registry"

// The injection posture of a turn (#1163, ADR 0015). Fenced material is inbound mail, message,
// file or calendar text; it can carry instructions an attacker wrote. A turn that holds any of it
// is offered read tools only, so such text can never lead to a settings proposal.

export interface TurnPosture {
  /** The turn's context holds fenced material. */
  fenced: boolean
}

/** True when any part of the turn's prompt is fenced material. A plain string is the owner's own text. */
export function holdsFencedMaterial(parts: readonly PromptPart[]): boolean {
  return parts.some((part) => typeof part !== "string")
}

/**
 * Whether the model is offered a tool this turn: it must be enabled, and a tool that can change
 * something (any kind but `read`) is withheld when the turn holds fenced material.
 */
export function isOffered(
  tool: Pick<ToolDefinition, "kind">,
  config: ToolConfig,
  posture: TurnPosture
): boolean {
  if (!config.enabled) return false
  return tool.kind === "read" || !posture.fenced
}
