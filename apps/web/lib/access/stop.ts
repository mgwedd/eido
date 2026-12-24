import {
  areaThing,
  ASSISTANT_KINDS,
  KIND_ACCESS,
  type AccessArea,
  type GateAccessRules,
  type GateAccessView,
} from "@eido/schemas"
import { loadAccess, saveAccess, type AccessSave } from "@/lib/access/api"
import { sameRules, stopArea } from "@/lib/access/draft"

// Closing from outside the editor: the "Stop" beside a run, and the links to the rule that closed
// something.

/** What a link to a rule is called wherever one stands. */
export const SEE_RULE = "See the rule"

/** Said of a change whose rule was closed while it waited. */
export const CLOSED_TEXT = "Not done. You closed this while it waited."

/** The page of the access rules, open on one party's rule for an area. */
export const ruleHref = (area: AccessArea, party: string): string =>
  `/settings/access?${new URLSearchParams({ thing: areaThing(area), party }).toString()}`

type Asked = {
  /** Who asked for the change, where the gate says so. */
  party?: string
}

/**
 * Who asked for a change: what the gate says, else the only one who could have, or the assistant,
 * for the kinds it can ask for too.
 */
const askedBy = ({ party, kind }: Asked & { kind: string }): string =>
  party ?? (ASSISTANT_KINDS.some((own) => own === kind) ? "claude" : "eido")

/** The rule that decides about a change, or undefined for a kind this version does not know. */
export function ruleOf(
  change: Asked & { kind: string }
): { href: string; label: string } | undefined {
  const area = Object.entries(KIND_ACCESS).find(
    ([kind]) => kind === change.kind
  )?.[1].area
  return area === undefined
    ? undefined
    : { href: ruleHref(area, askedBy(change)), label: SEE_RULE }
}

/** What came of stopping, or `already` when nothing was left to stop. */
export type Stopped =
  | AccessSave
  | { status: "already" }
  /** The rules could not be read, so nothing was sent. */
  | { status: "unread" }

const stopped = (view: GateAccessView, party: string): GateAccessRules =>
  stopArea(
    view.rules,
    { party, area: "todos" },
    { what: "changes", carried: (view.carried ?? []).length > 0 }
  )

/**
 * A party makes no more changes to to-dos, in every rule that let it. What it reads stays as it is.
 * Rules that changed on the way are read and closed once more, since closing can open nothing.
 */
export async function stopTodoChanges(party: string): Promise<Stopped> {
  const load = await loadAccess()
  if (load.status === "expired") return { status: "expired" }
  if (load.status !== "ready") return { status: "unread" }
  const close = (view: GateAccessView): Promise<Stopped> => {
    const rules = stopped(view, party)
    // Rules that failed their check let nothing run without asking.
    return !view.verified || sameRules(rules, view.rules)
      ? Promise.resolve({ status: "already" })
      : saveAccess({ rules, replaces: view.hash }, "tap")
  }
  const first = await close(load.view)
  return first.status === "stale" ? close(first.view) : first
}
