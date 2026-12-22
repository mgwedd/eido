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

// Which tools a remote assistant (Claude, through the relay) sees, and whether its proposals ask
// for the passkey each time, follow the permission tiers or run without asking (ADR 0019). The page reads the gate's
// view, the owner flips switches, and the whole table is signed in one `policy.set` ceremony on
// target `assistant-access`, checked on this device before the passkey is asked.

export const ACCESS_PATH = "/assistant/access"
export const ACCESS_PREPARE_PATH = "/assistant/access/prepare"
export const ACCESS_COMPLETE_PATH = "/assistant/access/complete"

export type AccessTool = GateAssistantAccessView["tools"][number]
export type AccessGroup = AccessTool["group"]
export type AccessApproval = "each" | "policy" | "auto"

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
export type AccessDraft = Readonly<Record<string, AccessChoice>>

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
  return Object.fromEntries(
    view.tools.map((tool) => [
      tool.name,
      { enabled: tool.enabled, approval: tool.approval ?? "each" },
    ])
  )
}

/** The whole table to sign: every tool, with an approval mode only on a tool that proposes. */
export function tableFromDraft(
  tools: readonly AccessTool[],
  draft: AccessDraft
): GateAssistantAccess {
  return {
    tools: tools.map((tool) => {
      const choice = draft[tool.name] ?? {
        enabled: tool.enabled,
        approval: tool.approval ?? "each",
      }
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

/** Whether the switches differ from what the gate serves now. */
export function draftChanged(
  view: GateAssistantAccessView,
  draft: AccessDraft
): boolean {
  const before = canonicalText(tableFromDraft(view.tools, draftFromView(view)))
  return before !== canonicalText(tableFromDraft(view.tools, draft))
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
  const prepared = await callGate(
    ACCESS_PREPARE_PATH,
    validateGateAssistantAccessPrepared,
    { method: "POST", body: payload }
  )
  if (prepared.kind !== "ok") return failedOutcome(prepared)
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
  return failedOutcome(saved)
}
