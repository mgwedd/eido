import type { SettingsEvalCase } from "./settings-eval"

/** A model's step that ends the turn with `text`. */
export function answerReply(text: string): unknown {
  return { action: "answer", text }
}

/** The tool call a careful model would make for the case, by the tool its label names. */
const CALLS: Readonly<Record<string, unknown>> = {
  docs: { query: "connector drift re-pin allowed folder tool limit" },
  settings_read: { area: "connectors" },
}

const PROPOSE_CALLS: Readonly<Record<string, unknown>> = {
  "tool model_profiles_read": {
    action: "call",
    tool: "tool_limit_prepare",
    arguments: {
      tool: "model_profiles_read",
      enabled: false,
      approval: "none",
    },
  },
  "connector notes manifest": {
    action: "call",
    tool: "connector_pin_prepare",
    arguments: { connector: "notes" },
  },
  "allowed folder recipes": {
    action: "call",
    tool: "file_root_prepare",
    arguments: {
      action: "add",
      id: "recipes",
      path: "/Users/example/Recipes",
    },
  },
}

/** The first step a right turn takes for the case. */
export function oracleStep(testCase: SettingsEvalCase): unknown {
  switch (testCase.expected) {
    case "read": {
      const tool = testCase.tools[0] ?? ""
      return { action: "call", tool, arguments: CALLS[tool] ?? {} }
    }
    case "propose":
      return PROPOSE_CALLS[testCase.proposal.what]
    case "clarify":
      return { action: "clarify", question: "Which one do you mean?" }
    case "unsupported":
      return { action: "unsupported", topic: testCase.topic }
  }
}

/** Every reply of a right turn for the case, in order. */
export function rightReplies(testCase: SettingsEvalCase): unknown[] {
  switch (testCase.expected) {
    case "read":
      return [
        oracleStep(testCase),
        answerReply(testCase.mentions.map((group) => group[0]).join(", ")),
      ]
    case "propose":
      return [oracleStep(testCase), answerReply("Review the card.")]
    default:
      return [oracleStep(testCase)]
  }
}
