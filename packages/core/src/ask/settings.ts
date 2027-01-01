import { validateAskSettingsProposal } from "@eido/schemas"
import type { AskSettingsProposal } from "@eido/schemas"
import { PromptTooLargeError } from "../inference/errors"
import { MATERIAL_RULES, fence, toMaterial } from "../inference/fence"
import type { PromptPart } from "../inference/fence"
import type { ModelClient } from "../inference/types"
import { McpError, createMcpClient, holdsFencedMaterial } from "../mcp"
import { coverageLabel } from "./answer"
import type { AskResult, AskSettingsDeps } from "./types"

export type { AskRole, AskSettingsDeps } from "./types"

// Settings mode of the Ask panel (#1163, ADR 0015). The local model answers a question about the
// owner's settings by calling the settings toolkit over MCP, one JSON step at a time. A tool that
// could change something returns a proposal, which goes back to the owner as a card; nothing here
// posts a ceremony. Every tool result is fenced, and the turn's posture is computed from its
// prompt parts, so once a result is in the prompt only read tools are offered. The prompt starts
// with the read tools, which are the same in every step and for every question, so llama-server
// keeps them in its prompt cache; what differs comes after them.

/** Model steps per turn: enough to read, then propose or answer. */
export const SETTINGS_STEP_LIMIT = 4

/** Proposals per turn; the response schema caps the list at the same number. */
export const SETTINGS_PROPOSAL_LIMIT = 4

/** A tool result longer than this is cut before it is fenced. */
const RESULT_CHARS = 6000

const ANSWER_CHARS = 4000

/** The answer when the steps ran out after a proposal: the cards carry the change. */
export const PROPOSAL_ANSWER = "Review the proposed change below."

// Nouns of the settings the toolkit reads or proposes changes to, or names the place to change,
// and verbs that change one.
const SETTINGS_NOUN =
  /\b(?:settings_read|stack_settings_read|inference_capabilities_read|model_profiles_read|tool_limit_prepare|connector_pin_prepare|file_roots_read|file_root_prepare|settings?|connectors?|manifests?|re-?pin(?:ned|ning)?|passkeys?|device keys?|push (?:notifications?|subscriptions?)|permission tiers?|permissions|tool limits?|approval levels?|settings tools?|inference|local model|model profiles?|(?:remote|outside) (?:ais?|models?)|file roots?|allowed folders?|approved folders?|stack\.env|api keys?|vendor keys?|client secrets?|app passwords?|recovery (?:code|kit|phrase)s?)\b/iu
const SETTINGS_VERB =
  /\b(?:turn (?:on|off)|switch (?:on|off)|enabled?|disabled?|enabling|disabling|re-?pin|change|configure|set|update|rotate|replace|add|allow|remove|move)\b/iu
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

/**
 * Settings the toolkit cannot change, and the card in the chat that can (#1192). The model names only the
 * topic; core writes the answer, so a tool result cannot steer the owner to another place.
 */
export const UNSUPPORTED_DESTINATIONS = {
  "vendor-keys": {
    action: "change vendor API keys",
    place: "AI model",
    path: "/?open=model",
  },
  "connector-accounts": {
    action: "change connector accounts or secrets",
    place: "Connections",
    path: "/?open=connections",
  },
  "local-model": {
    action: "change the local model",
    place: "AI model",
    path: "/?open=model",
  },
  services: {
    action: "manage services or read logs",
    place: "Is eido healthy",
    path: "/?open=health",
  },
  devices: {
    action: "add or revoke passkeys and devices",
    place: "Passkeys and devices",
    path: "/?open=devices",
  },
  recovery: {
    action: "change recovery",
    place: "Recovery",
    path: "/?open=recovery",
  },
  "new-connector": {
    action: "add or pin a new connector",
    place: "Connections",
    path: "/?open=connections",
  },
  "stack-settings": {
    action: "change stack settings",
    place: "stack.env on the Mac",
    path: "docs/reference/settings.md",
  },
  "permission-tiers": {
    action: "change permission tiers",
    place: "Who gets what",
    path: "/?open=access",
  },
} as const satisfies Record<
  string,
  { action: string; place: string; path: string }
>

export type UnsupportedTopic = keyof typeof UNSUPPORTED_DESTINATIONS

const UNSUPPORTED_TOPICS = Object.keys(UNSUPPORTED_DESTINATIONS).filter(
  isUnsupportedTopic
)

function isUnsupportedTopic(value: unknown): value is UnsupportedTopic {
  return (
    typeof value === "string" && Object.hasOwn(UNSUPPORTED_DESTINATIONS, value)
  )
}

/** The answer for a setting no tool changes: where the owner changes it instead. */
export function unsupportedAnswer(topic: UnsupportedTopic): string {
  const { action, place, path } = UNSUPPORTED_DESTINATIONS[topic]
  return `I can't ${action} here. Do it at ${place} (${path}).`
}

// A request that names a secret. It never reaches the model: the owner may have typed the value.
const VENDOR_SECRET =
  /\b(?:api[ -]?keys?|vendor keys?|(?:openai|anthropic|vendor|provider) (?:keys?|tokens?))\b/iu
const ANY_SECRET =
  /\b(?:api[ -]?keys?|vendor keys?|client secrets?|app passwords?|passwords?|secrets?|(?:access|refresh|api|bearer) tokens?|credentials?)\b/iu

/**
 * The fixed answer for a request about a secret, or null. A secret is set only in the signed
 * flows of its card, so the answer names that card and the question is never sent to the model.
 */
export function secretAnswer(question: string): string | null {
  if (!ANY_SECRET.test(question)) return null
  const topic = VENDOR_SECRET.test(question)
    ? "vendor-keys"
    : "connector-accounts"
  const { place, path } = UNSUPPORTED_DESTINATIONS[topic]
  return `Secrets never pass through the assistant. Set it at ${place} (${path}), where you approve the change with your passkey.`
}

/** The whole turn for a request about a secret, or null. It needs no model. */
export function secretTurn(question: string): AskResult | null {
  const secret = secretAnswer(question)
  return secret === null ? null : settingsResult(secret, [])
}

const QUESTION_CHARS = 300

/** Stable across requests, so the server's prompt cache keeps it. */
export const SETTINGS_SYSTEM = [
  "You help the owner with Eido's settings, using only the tools listed in the request.",
  'Reply with JSON only. To use a tool: {"action":"call","tool":"<name>","arguments":{...}}. To finish: {"action":"answer","text":"..."}.',
  'If the request could mean two different settings, ask one short question instead: {"action":"clarify","question":"...?"}. You can ask only before you call a tool.',
  `If no tool can make the change, finish with {"action":"unsupported","topic":"<topic>"}, where topic is one of: ${UNSUPPORTED_TOPICS.join(", ")}.`,
  "Use the docs tool to explain a setting, a read tool to see its current state, and a prepare tool to propose a change the owner asked for.",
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
  | { action: "clarify"; question: string }
  | { action: "unsupported"; topic: UnsupportedTopic }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * The JSON-schema grammar for one step: only the tools offered this step can be named, and a
 * clarifying question only while `clarify` is set (before any tool result is in the prompt).
 */
export function stepSchema(
  tools: readonly string[],
  clarify = false
): Record<string, unknown> {
  const answer = {
    type: "object",
    additionalProperties: false,
    required: ["action", "text"],
    properties: {
      action: { const: "answer" },
      text: { type: "string", minLength: 1, maxLength: ANSWER_CHARS },
    },
  }
  const unsupported = {
    type: "object",
    additionalProperties: false,
    required: ["action", "topic"],
    properties: {
      action: { const: "unsupported" },
      topic: { type: "string", enum: [...UNSUPPORTED_TOPICS] },
    },
  }
  const question = {
    type: "object",
    additionalProperties: false,
    required: ["action", "question"],
    properties: {
      action: { const: "clarify" },
      question: {
        type: "string",
        minLength: 2,
        maxLength: QUESTION_CHARS,
        pattern: "^[^?]+\\?$",
      },
    },
  }
  const call = {
    type: "object",
    additionalProperties: false,
    required: ["action", "tool", "arguments"],
    properties: {
      action: { const: "call" },
      tool: { type: "string", enum: [...tools] },
      arguments: { type: "object" },
    },
  }
  return {
    oneOf: [
      ...(tools.length === 0 ? [] : [call]),
      answer,
      unsupported,
      ...(clarify ? [question] : []),
    ],
  }
}

/** One question: a single sentence that ends with its only question mark. */
function clarifyingQuestion(value: unknown): string | null {
  if (typeof value !== "string") return null
  const question = value.trim()
  if (question.length < 2 || question.length > QUESTION_CHARS) return null
  return question.indexOf("?") === question.length - 1 ? question : null
}

/** The model's step, checked field by field. Null when it is not a usable step. */
export function parseStep(
  text: string,
  tools: readonly string[],
  clarify = false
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
  if (value.action === "unsupported")
    return isUnsupportedTopic(value.topic)
      ? { action: "unsupported", topic: value.topic }
      : null
  if (value.action === "clarify") {
    const question = clarify ? clarifyingQuestion(value.question) : null
    return question === null ? null : { action: "clarify", question }
  }
  if (value.action !== "call") return null
  const tool = value.tool
  if (typeof tool !== "string" || !tools.includes(tool)) return null
  const args = value.arguments ?? {}
  if (!isRecord(args)) return null
  return { action: "call", tool, arguments: args }
}

function toolSection(heading: string, tools: readonly ToolInfo[]): string {
  if (tools.length === 0) return ""
  return `${[
    heading,
    ...tools.map(
      (tool) =>
        `- ${tool.name}: ${tool.description} Arguments: ${JSON.stringify(tool.inputSchema)}`
    ),
  ].join("\n")}\n\n`
}

/**
 * The offered tools, for the start of the prompt: the read tools, then the others in a section of
 * their own. The others drop out after the first tool result, and the text before them stays the
 * same to the byte.
 */
function toolSections(
  tools: readonly ToolInfo[],
  isRead: (name: string) => boolean
): string {
  return [
    toolSection(
      "Read tools:",
      tools.filter((tool) => isRead(tool.name))
    ),
    toolSection(
      "Prepare tools:",
      tools.filter((tool) => !isRead(tool.name))
    ),
  ].join("")
}

/** The end of the prompt, in core's own words, so that a tool result is never the last thing read. */
function closingLine(names: readonly string[]): string {
  return names.length === 0
    ? "No tools are offered now. Answer with one JSON step."
    : `Tools offered now: ${names.join(", ")}. Reply with one JSON step.`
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
  const secret = secretTurn(question)
  if (secret !== null) return secret
  const parts: PromptPart[] = [`The owner asks: ${question}\n\n`]
  const toolkit = deps.toolkit(() => ({ fenced: holdsFencedMaterial(parts) }))
  const mcp = createMcpClient(toolkit.server.handle)
  const isRead = (name: string): boolean =>
    toolkit.registry.get(name)?.kind === "read"
  const allowed = (name: string): boolean =>
    deps.role === "owner" || isRead(name)
  const proposals: AskSettingsProposal[] = []
  await mcp.initialize()

  for (let step = 1; step <= SETTINGS_STEP_LIMIT; step++) {
    const tools = (await mcp.listTools()).filter((tool) => allowed(tool.name))
    const names = tools.map((tool) => tool.name)
    // A question asked after a tool result could carry that result's words to the owner.
    const clarify = !holdsFencedMaterial(parts)
    let reply
    try {
      reply = await client.complete({
        kind: "ask.settings",
        system: SETTINGS_SYSTEM,
        messages: [
          {
            role: "user",
            content: [
              toolSections(tools, isRead),
              ...parts,
              closingLine(names),
            ],
          },
        ],
        jsonSchema: stepSchema(names, clarify),
        temperature: 0,
      })
    } catch (error) {
      if (error instanceof PromptTooLargeError)
        return settingsRefused("the question does not fit the model's context")
      throw error
    }
    const parsed = parseStep(reply.text, names, clarify)
    if (parsed === null)
      return settingsRefused("the model did not return a usable step")
    if (parsed.action === "answer")
      return settingsResult(parsed.text, proposals)
    if (parsed.action === "clarify") return settingsResult(parsed.question, [])
    if (parsed.action === "unsupported")
      return settingsResult(unsupportedAnswer(parsed.topic), proposals)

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
