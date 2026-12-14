import type { MessagesConversation } from "@eido/schemas"
import { Badge } from "@eido/ui/components/badge"
import { handlesOf, type RowChange } from "@/lib/messages-conversations"

/** The reader's service for a conversation, as the designs show it. */
export function ServiceChip({
  service,
}: {
  service: MessagesConversation["service"]
}) {
  return <Badge variant="secondary">{service}</Badge>
}

export const typeLabel = (conversation: MessagesConversation) =>
  conversation.style === "group" ? "Group" : "Direct"

const CHIP_CLASS = {
  adding: "border-status-ok/40 text-status-ok",
  removing: "border-status-warn/40 text-status-warn",
} as const

/**
 * What a row's change is. A signed row that stays reads `keepLabel` ("Allowed" in the picker,
 * "Keeping" in the review); a row that is neither signed nor selected has no chip.
 */
export function ChangeChip({
  change,
  keepLabel,
}: {
  change: RowChange
  keepLabel: string
}) {
  if (change === "none") return null
  if (change === "keeping")
    return <Badge variant="secondary">{keepLabel}</Badge>
  return (
    <Badge variant="outline" className={CHIP_CLASS[change]}>
      {change === "adding" ? "Adding" : "Removing"}
    </Badge>
  )
}

/**
 * Who a conversation is with: a group's name over its handles, a direct conversation's handles
 * alone. Handles wrap and are never cut off.
 */
export function ConversationName({
  conversation,
}: {
  conversation: MessagesConversation
}) {
  const name =
    conversation.style === "group" ? (conversation.displayName ?? null) : null
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      {name === null ? null : (
        <span className="text-sm font-medium break-words">{name}</span>
      )}
      <span className="font-mono text-sm break-words">
        {handlesOf(conversation)}
      </span>
    </span>
  )
}
