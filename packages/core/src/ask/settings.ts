import { validateAskSettingsProposal } from "@eido/schemas"
import type { AskSettingsProposal } from "@eido/schemas"
import { PromptTooLargeError } from "../inference/errors"
import { MATERIAL_RULES, fence, toMaterial } from "../inference/fence"
import type { PromptPart } from "../inference/fence"
import type { ModelClient } from "../inference/types"
import { McpError, createMcpClient, holdsFencedMaterial } from "../mcp"
import type { SettingsToolkit, TurnPosture } from "../mcp"
import { coverageLabel } from "./answer"
import type { AskResult } from "./types"

// Settings mode of the Ask panel (#1163, ADR 0015). The local model answers a question about the
// owner's settings by calling the settings toolkit over MCP, one JSON step at a time. A tool that
// could change something returns a proposal, which goes back to the owner as a card; nothing here
// posts a ceremony. Every tool result is fenced, and the turn's posture is computed from its
// prompt parts, so once a result is in the prompt only read tools are offered.

/** Who is asking (ADR 0010). The assistant role is offered read tools only and gets no proposal. */
export type AskRole = "owner" | "assistant"

export interface AskSettingsDeps {
  /** A toolkit for this turn, whose server reads the turn's posture from `posture`. */
  toolkit: (posture: () => TurnPosture) => SettingsToolkit
  role: AskRole
}

/** Model steps per turn: enough to read, then propose or answer. */
export const SETTINGS_STEP_LIMIT = 4

/** Proposals per turn; the response schema caps the list at the same number. */
export const SETTINGS_PROPOSAL_LIMIT = 4

/** A tool result longer than this is cut before it is fenced. */
const RESULT_CHARS = 6000

const ANSWER_CHARS = 4000

/** The answer when the steps ran out after a proposal: the cards carry the change. */
export const PROPOSAL_ANSWER = "Review the proposed change below."

// Nouns of the settings the toolkit reads or proposes changes to, and verbs that change one.
const SETTINGS_NOUN =
  /\b(?:settings_read|tool_limit_prepare|connector_pin_prepare|settings?|connectors?|manifests?|re-?pin(?:ned|ning)?|passkeys?|device keys?|push (?:notifications?|subscriptions?)|permission tiers?|permissions|tool limits?|approval levels?|settings tools?)\b/iu
const SETTINGS_VERB =
  /\b(?:turn (?:on|off)|switch (?:on|off)|enabled?|disabled?|enabling|disabling|re-?pin|change|configure)\b/iu
const SETTINGS_QUESTION =
  /\b(?:what does|what is|how do i|how can i|which|why is|is)\b/iu

/**
 * Whether a question is about the owner's settings. Conservative: a settings noun with a verb that
 * changes one, or with a question about it. "When did Sam send the connector invoice" stays in mail.
 */
export function isSettingsQuestion(question: string): boolean {
  if (!SETTINGS_NOUN.test(question)) return false
  return SETTINGS_VERB.test(question) || SETTINGS_QUESTION.test(question)
}

/** Stable across requests, so the server's prompt cache keeps it. */
export const SETTINGS_SYSTEM = [
  "You help the owner with Eido's settings, using only the tools listed in the request.",
  'Reply with JSON only. To use a tool: {"action":"call","tool":"<name>","arguments":{...}}. To finish: {"action":"answer","text":"..."}.',
  "Use the docs tool to explain a setting, settings_read to see its current state, and a prepare tool to propose a change the owner asked for.",
  "A prepare tool only proposes: the owner approves the change with a passkey. Never say a setting was changed.",
  "Answer briefly once you have what the owner asked for.",
  MATERIAL_RULES,
].join("\n")

interface ToolInfo {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

type Step =
  | { action: "call"; tool: string; arguments: Record<string, unknown> }
  | { action: "answer"; text: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** The JSON-schema grammar for one step: only the tools offered this step can be named. */
export function stepSchema(tools: readonly string[]): Record<string, unknown> {
  const answer = {
    type: "object",
    additionalProperties: false,
    required: ["action", "text"],
    properties: {
      action: { const: "answer" },
      text: { type: "string", minLength: 1, maxLength: ANSWER_CHARS },
    },
  }
  if (tools.length === 0) return answer
  return {
    oneOf: [
      {
        type: "object",
        additionalProperties: false,
        required: ["action", "tool", "arguments"],
        properties: {
          action: { const: "call" },
          tool: { type: "string", enum: [...tools] },
          arguments: { type: "object" },
        },
      },
      answer,
    ],
  }
}

/** The model's step, checked field by field. Null when it is not a usable step. */
export function parseStep(
  text: string,
  tools: readonly string[]
): Step | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  if (value.action === "answer") {
    if (typeof value.text !== "string") return null
    const answer = value.text.trim()
    return answer === "" ? null : { action: "answer", text: answer }
  }
  if (value.action !== "call") return null
  const tool = value.tool
  if (typeof tool !== "string" || !tools.includes(tool)) return null
  const args = value.arguments ?? {}
  if (!isRecord(args)) return null
  return { action: "call", tool, arguments: args }
}

function toolList(tools: readonly ToolInfo[]): string {
  if (tools.length === 0) return "No tools are offered now. Answer."
  return [
    "Tools offered now:",
    ...tools.map(
      (tool) =>
        `- ${tool.name}: ${tool.description} Arguments: ${JSON.stringify(tool.inputSchema)}`
    ),
  ].join("\n")
}

function resultText(texts: readonly string[]): string {
  const text = texts.join("\n")
  return text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS)}…` : text
}

function proposalFrom(
  structured: Record<string, unknown> | undefined
): AskSettingsProposal | null {
  if (structured === undefined) return null
  const checked = validateAskSettingsProposal(structured["proposal"])
  return checked.ok ? checked.value : null
}

/** An answered settings turn: no messages were searched, so coverage is zero. */
export function settingsResult(
  answer: string,
  proposals: readonly AskSettingsProposal[]
): AskResult {
  return {
    status: "answered",
    answer,
    citations: [],
    coverage: {
      searched: 0,
      matched: 0,
      readInFull: 0,
      label: coverageLabel(0, 0),
    },
    facts: { matchCount: 0 },
    figures: [
      { key: "matched", value: 0, location: "/coverage/matched" },
      { key: "searched", value: 0, location: "/coverage/searched" },
      { key: "readInFull", value: 0, location: "/coverage/readInFull" },
    ],
    followUps: [],
    droppedTags: [],
    possiblyTruncated: false,
    ...(proposals.length === 0 ? {} : { proposals: [...proposals] }),
  }
}

function settingsRefused(reason: string): AskResult {
  return {
    status: "refused",
    answer: "",
    citations: [],
    coverage: {
      searched: 0,
      matched: 0,
      readInFull: 0,
      label: coverageLabel(0, 0),
    },
    facts: { matchCount: null },
    figures: [],
    followUps: [],
    droppedTags: [],
    possiblyTruncated: false,
    reason,
  }
}

/**
 * One settings turn on `client`: list the offered tools, ask the model for a step, run the call
 * through the MCP server, fence its result into the next step's prompt, and repeat until the model
 * answers or `SETTINGS_STEP_LIMIT` steps have run.
 */
export async function askSettings(
  question: string,
  deps: AskSettingsDeps,
  client: ModelClient
): Promise<AskResult> {
  const parts: PromptPart[] = [`The owner asks: ${question}\n\n`]
  const toolkit = deps.toolkit(() => ({ fenced: holdsFencedMaterial(parts) }))
  const mcp = createMcpClient(toolkit.server.handle)
  const allowed = (name: string): boolean =>
    deps.role === "owner" || toolkit.registry.get(name)?.kind === "read"
  const proposals: AskSettingsProposal[] = []
  await mcp.initialize()

  for (let step = 1; step <= SETTINGS_STEP_LIMIT; step++) {
    const tools = (await mcp.listTools()).filter((tool) => allowed(tool.name))
    const names = tools.map((tool) => tool.name)
    let reply
    try {
      reply = await client.complete({
        kind: "ask.settings",
        system: SETTINGS_SYSTEM,
        messages: [
          { role: "user", content: [...parts, `\n${toolList(tools)}`] },
        ],
        jsonSchema: stepSchema(names),
        temperature: 0,
      })
    } catch (error) {
      if (error instanceof PromptTooLargeError)
        return settingsRefused("the question does not fit the model's context")
      throw error
    }
    const parsed = parseStep(reply.text, names)
    if (parsed === null)
      return settingsRefused("the model did not return a usable step")
    if (parsed.action === "answer")
      return settingsResult(parsed.text, proposals)

    let texts: string[]
    try {
      const result = await mcp.callTool(parsed.tool, parsed.arguments)
      texts = result.content.map((part) => part.text)
      const proposal = proposalFrom(result.structuredContent)
      if (
        proposal !== null &&
        deps.role === "owner" &&
        proposals.length < SETTINGS_PROPOSAL_LIMIT
      )
        proposals.push(proposal)
    } catch (error) {
      if (!(error instanceof McpError)) throw error
      texts = [`error: ${error.message}`]
    }
    parts.push(
      `Step ${String(step)}: you called ${parsed.tool}. Its arguments and result:\n`,
      fence(
        toMaterial(
          `arguments: ${JSON.stringify(parsed.arguments)}\n${resultText(texts)}`,
          { source: "tool" }
        )
      ),
      "\n\n"
    )
  }
  if (proposals.length > 0) return settingsResult(PROPOSAL_ANSWER, proposals)
  return settingsRefused("the settings lookup did not finish")
}
