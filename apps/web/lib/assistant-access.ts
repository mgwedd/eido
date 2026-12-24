import {
  validateGateAssistantAccessPrepared,
  validateGateAssistantAccessSaved,
  validateGateAssistantAccessView,
  type GateAssistantAccess,
  type GateAssistantAccessPrepared,
  type GateAssistantAccessView,
} from "@eido/schemas"
import { canonicalize, sha256 } from "@/lib/approval/canonical"
import { controlChallenge, submitControl } from "@/lib/admin/control"
import { callGate } from "@/lib/admin/gate"
import { failedOutcome, type ToolLimitOutcome } from "@/lib/ask-settings"
import {
  accessRefusal,
  emailRulesDraft,
  emailRulesFromDraft,
  emailRulesProblem,
  type EmailRulesDraft,
} from "@/lib/email-rules"

// Which tools a remote assistant (Claude, through the relay) sees, and whether its proposals ask
// for the passkey each time, follow the permission tiers, run without asking or, for emails,
// follow the owner's email rules (ADR 0019). The page reads the gate's view, the owner flips
// switches and edits those rules, and the whole table is signed in one `policy.set` ceremony on
// target `assistant-access`, checked on this device before the passkey is asked.

export const ACCESS_PATH = "/assistant/access"
export const ACCESS_PREPARE_PATH = "/assistant/access/prepare"
export const ACCESS_COMPLETE_PATH = "/assistant/access/complete"

export type AccessTool = GateAssistantAccessView["tools"][number]
export type AccessGroup = AccessTool["group"]
export type AccessApproval = "each" | "policy" | "auto" | "rules"

/** What reading the view came to. */
export type AccessLoad =
  | { status: "ready"; view: GateAssistantAccessView }
  | { status: "expired" }
  | { status: "unreachable" }
  | { status: "error" }

/** The groups in the order the page shows them, with their headings. */
export const ACCESS_GROUPS: readonly { group: AccessGroup; title: string }[] = [
  { group: "status", title: "Status" },
  { group: "things", title: "Things" },
  { group: "calendar", title: "Calendar" },
  { group: "reminders", title: "Reminders" },
  { group: "proposals", title: "Proposals" },
]

export const APPROVAL_LABELS: Readonly<Record<AccessApproval, string>> = {
  each: "Ask for my passkey each time",
  policy: "Follow my permission tiers",
  auto: "Run without asking",
  rules: "Follow my email rules",
}

/** The approval modes the page offers for a tool. */
export function approvalModes(tool: AccessTool): readonly AccessApproval[] {
  if (tool.rulesAllowed === true) return ["each", "rules"]
  return tool.autoAllowed === true
    ? ["each", "policy", "auto"]
    : ["each", "policy"]
}

export const ACCESS_MESSAGES = {
  loading: "Loading Claude access…",
  unverified:
    "The stored access could not be verified, so only status tools are on.",
  unreachable: "The gate did not answer. Check that Tailscale is connected.",
  error: "Claude access could not be read.",
  signing: "Signing…",
} as const

/** One tool's switch and, for a proposal, its approval mode. */
export type AccessChoice = { enabled: boolean; approval: AccessApproval }
type ToolChoices = Readonly<Record<string, AccessChoice>>
export type AccessDraft = {
  tools: ToolChoices
  /** The email rules as typed: the signed ones, or what the gate suggests. */
  emailRules?: EmailRulesDraft
}

export const EMPTY_DRAFT: AccessDraft = { tools: {} }

/** A tool's choice in the draft, or as the gate serves it. */
export function choiceOf(tool: AccessTool, draft: AccessDraft): AccessChoice {
  return (
    draft.tools[tool.name] ?? {
      enabled: tool.enabled,
      approval: tool.approval ?? "each",
    }
  )
}

/** Reads the gate's view of every tool and its access. */
export async function loadAssistantAccess(
  signal?: AbortSignal
): Promise<AccessLoad> {
  const outcome = await callGate(
    ACCESS_PATH,
    validateGateAssistantAccessView,
    signal === undefined ? {} : { signal }
  )
  switch (outcome.kind) {
    case "ok":
      return { status: "ready", view: outcome.value }
    case "expired":
    case "step-up":
      return { status: "expired" }
    case "unreachable":
      return { status: "unreachable" }
    default:
      return { status: "error" }
  }
}

/** The switches as the gate serves them now. */
export function draftFromView(view: GateAssistantAccessView): AccessDraft {
  return {
    tools: Object.fromEntries(
      view.tools.map((tool) => [tool.name, choiceOf(tool, EMPTY_DRAFT)])
    ),
    ...(view.emailRules === undefined
      ? {}
      : { emailRules: emailRulesDraft(view.emailRules) }),
  }
}

/**
 * The draft with one tool switched. Turning the email tool on while no rules are signed picks the
 * rules, so the owner sees the suggested ones and signs them; switching it off again puts its
 * approval mode back, so nothing is left to sign.
 */
export function withToggle(
  view: GateAssistantAccessView,
  draft: AccessDraft,
  name: string,
  enabled: boolean
): AccessDraft {
  const tool = view.tools.find((candidate) => candidate.name === name)
  if (tool === undefined) return draft
  const suggests =
    tool.rulesAllowed === true &&
    view.table.email === undefined &&
    draft.emailRules !== undefined
  const approval = !suggests
    ? choiceOf(tool, draft).approval
    : enabled
      ? "rules"
      : (tool.approval ?? "each")
  return {
    ...draft,
    tools: { ...draft.tools, [name]: { enabled, approval } },
  }
}

/** The draft with one tool's approval mode changed. */
export function withApproval(
  draft: AccessDraft,
  name: string,
  approval: AccessApproval
): AccessDraft {
  return {
    ...draft,
    tools: { ...draft.tools, [name]: { enabled: true, approval } },
  }
}

/** True while a tool is on and follows the email rules, which is when the page shows them. */
export const followsEmailRules = (choice: AccessChoice): boolean =>
  choice.enabled && choice.approval === "rules"

/**
 * The whole table to sign: every tool, with an approval mode only on a tool that proposes, and
 * the email rules. Edited rules are signed only while the page shows them; otherwise the signed
 * ones are kept as they are.
 */
export function tableFromDraft(
  view: Pick<GateAssistantAccessView, "tools" | "table">,
  draft: AccessDraft
): GateAssistantAccess {
  const shown = view.tools.some((tool) =>
    followsEmailRules(choiceOf(tool, draft))
  )
  const email =
    shown && draft.emailRules !== undefined
      ? emailRulesFromDraft(draft.emailRules)
      : view.table.email
  return {
    ...(email === undefined ? {} : { email }),
    tools: view.tools.map((tool) => {
      const choice = choiceOf(tool, draft)
      return tool.readOnly
        ? { name: tool.name, enabled: choice.enabled }
        : {
            name: tool.name,
            enabled: choice.enabled,
            approval: choice.approval,
          }
    }),
  }
}

/** Whether the switches or the email rules differ from what the gate serves now. */
export function draftChanged(
  view: GateAssistantAccessView,
  draft: AccessDraft
): boolean {
  const before = canonicalText(tableFromDraft(view, draftFromView(view)))
  return before !== canonicalText(tableFromDraft(view, draft))
}

function canonicalText(value: unknown): string | undefined {
  try {
    return new TextDecoder().decode(canonicalize(value))
  } catch {
    return undefined
  }
}

/**
 * Checks on this device that the gate prepared exactly the table asked for: the same canonical
 * JSON, hashing to `payloadHash`, under the control-ceremony challenge over those values.
 */
export async function checkAccessPrepared(
  prepared: GateAssistantAccessPrepared,
  payload: GateAssistantAccess
): Promise<boolean> {
  const want = canonicalText(payload)
  if (want === undefined || canonicalText(prepared.table) !== want) return false
  if ((await sha256(canonicalize(prepared.table))) !== prepared.payloadHash)
    return false
  return (await controlChallenge(prepared)) === prepared.challenge
}

/** Prepares the table on the gate, checks it, signs it with the passkey and stores it. */
export async function signAssistantAccess(
  payload: GateAssistantAccess
): Promise<ToolLimitOutcome> {
  const problem =
    payload.email === undefined ? undefined : emailRulesProblem(payload.email)
  if (problem !== undefined) return { status: "refused", message: problem }
  const prepared = await callGate(
    ACCESS_PREPARE_PATH,
    validateGateAssistantAccessPrepared,
    { method: "POST", body: payload }
  )
  if (prepared.kind !== "ok") return refusedAccess(prepared)
  if (!(await checkAccessPrepared(prepared.value, payload)))
    return { status: "mismatch" }
  const table = prepared.value.table
  const saved = await submitControl(
    prepared.value,
    ACCESS_COMPLETE_PATH,
    validateGateAssistantAccessSaved,
    () => ({ table }),
    "authorization"
  )
  if (saved.kind === "ok") return { status: "saved" }
  if (saved.kind === "cancelled") return { status: "cancelled" }
  return refusedAccess(saved)
}

/** The outcome for a gate answer that was not a save, with its reason in the page's words. */
function refusedAccess(
  answer: Parameters<typeof failedOutcome>[0]
): ToolLimitOutcome {
  const outcome = failedOutcome(answer)
  return outcome.status === "refused" && outcome.message !== undefined
    ? { ...outcome, message: accessRefusal(outcome.message) }
    : outcome
}
