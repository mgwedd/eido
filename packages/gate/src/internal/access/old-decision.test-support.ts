import type {
  ConnectorOperation,
  GateAssistantAccess,
  GateAssistantEmailRules,
  Intent,
} from "@eido/schemas"
import { isPersonalDomain } from "../assistant/email-rules"

// What the gate decided before the access rules, copied from the code that decided it, so a test
// can hold the first rules against it after that code is gone. Where a copy would need more than
// the settings, it answers as if the change waited, which only makes the test stricter.

type Kind = Intent["kind"]

export type OldSettings = {
  access: GateAssistantAccess
  overlay: Readonly<Record<string, "auto" | "approval">>
}

/** The tools that were off until the owner signed them on. */
const SENSITIVE_TOOLS = ["propose_email", "reply_tracking", "ask_local"]

const entry = ({ access }: OldSettings, name: string) =>
  access.tools.find((tool) => tool.name === name)

/** Whether the assistant was offered a tool, with its connector on. */
export const oldOffered = (settings: OldSettings, name: string): boolean =>
  entry(settings, name)?.enabled ?? !SENSITIVE_TOOLS.includes(name)

const oldApproval = (settings: OldSettings, name: string) =>
  entry(settings, name)?.approval ?? "each"

/** The kinds the shipped table let run. */
const SHIPPED_AUTO: readonly Kind[] = [
  "email.draft",
  "email.label",
  "email.archive",
  "email.markRead",
  "calendar.create",
  "calendar.edit",
  "calendar.delete",
  "file.create",
  "file.rename",
  "file.move",
  "things.add_todo",
]
const AUTO_MODE: readonly Kind[] = [
  "things.add_todo",
  "things.update_todo",
  "things.schedule_todo",
  "things.complete_todo",
  "things.cancel_todo",
  "things.add_project",
]
const ALWAYS_ASKED =
  /^(?:apple\.|messages\.send$|confirm\.field$|file\.delete$|email\.(?:send|reply|forward|untrash)$)/

/** Whether a kind ran without asking: eido's own, or the assistant's under `auto`. */
export function oldKindRan(
  settings: OldSettings,
  kind: Kind,
  operation: Pick<ConnectorOperation, "reversibility" | "defaultTier">,
  assistantAuto = false
): boolean {
  const shipped = SHIPPED_AUTO.includes(kind) ? "auto" : "approval"
  const configured =
    settings.overlay[kind] ??
    (assistantAuto && AUTO_MODE.includes(kind) ? "auto" : shipped)
  return (
    configured === "auto" &&
    !ALWAYS_ASKED.test(kind) &&
    operation.defaultTier !== "forbidden" &&
    operation.reversibility === "reversible"
  )
}

/** Whether a to-do change of the assistant's ran without asking, whatever its text said. */
export const oldProposalRan = (
  settings: OldSettings,
  tool: string,
  kind: Kind,
  operation: Pick<ConnectorOperation, "reversibility" | "defaultTier">
): boolean =>
  oldOffered(settings, tool) &&
  oldApproval(settings, tool) === "auto" &&
  oldKindRan(settings, kind, operation, true)

const parents = (domain: string) => {
  const labels = domain.split(".")
  return labels.slice(0, -1).map((_, index) => labels.slice(index).join("."))
}

export type Known = {
  /** Addresses the owner approved an email to with their passkey. */
  addresses: ReadonlySet<string>
  /** Domains they said are a business on such a card. */
  businesses: ReadonlySet<string>
}

/** Whether the owner's rules let an email to one address go, its text aside. */
export function oldEmailWent(
  settings: OldSettings,
  address: string,
  known: Known
): boolean {
  const rules: GateAssistantEmailRules | undefined = settings.access.email
  if (
    rules === undefined ||
    rules.perDay === 0 ||
    !oldOffered(settings, "propose_email") ||
    oldApproval(settings, "propose_email") !== "rules"
  )
    return false
  const domain = address.slice(address.lastIndexOf("@") + 1)
  if (
    rules.ask.includes(address) ||
    rules.ask.includes(address.replace(/\+[^@]*@/, "@")) ||
    parents(domain).some((parent) => rules.ask.includes(parent))
  )
    return false
  if (rules.allow.includes(address)) return true
  if (isPersonalDomain(domain)) return false
  if (rules.allow.includes(domain)) return true
  return (
    rules.business !== "ask" &&
    known.businesses.has(domain) &&
    known.addresses.has(address)
  )
}
