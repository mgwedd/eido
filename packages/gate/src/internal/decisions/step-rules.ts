import type { DatabaseSync } from "node:sqlite"
import { isPersonalDomain } from "@eido/schemas"
import type { GateAccessGroup } from "@eido/schemas"
import { accessState } from "../access/layers"
import type { AccessState } from "../access/layers"
import {
  approvedRecipients,
  confirmedDomains,
  madeOf,
  plainAddress,
} from "../assistant/email-rules"
import { listAddresses } from "../mail-sort/lists"
import type { StepRules } from "./places"

// What every step in the gate is decided by: the owner's rules in force, and who the gate itself
// knows the owner has written to (ADR 0023). Nothing core or a remote assistant says counts here.

/**
 * The kinds of sender an address is, by the emails the owner approved with their passkey and eido
 * sent. It only says which line speaks for an address: the email checks judge each email all the
 * same. Worked out once, and only when a rule asks.
 */
export function senderKinds(
  db: DatabaseSync
): (address: string) => readonly string[] {
  let written: ReadonlySet<string> | undefined
  let confirmed: ReturnType<typeof confirmedDomains> | undefined
  return (address) => {
    written ??= approvedRecipients(db)
    const plain = plainAddress(address)?.toLowerCase()
    if (plain === undefined || !written.has(plain)) return ["new"]
    const domain = plain.slice(plain.lastIndexOf("@") + 1)
    confirmed ??= confirmedDomains(db)
    const personal =
      isPersonalDomain(domain) || madeOf(confirmed, domain) === "personal"
    return personal ? ["written"] : ["written", "written-business"]
  }
}

/** The rules in force, with the gate's own facts, for deciding steps. */
export function stepRules(
  db: DatabaseSync,
  { layers, carried }: Pick<AccessState, "layers" | "carried"> = accessState(db)
): StepRules {
  const names = (...kinds: GateAccessGroup["kind"][]) =>
    layers.some((layer) =>
      layer.groups.some((group) => kinds.includes(group.kind))
    )
  return {
    layers,
    ...(carried === undefined ? {} : { carried }),
    ...(names("sender") ? { senderKinds: senderKinds(db) } : {}),
    ...(names("person", "company")
      ? { listedSenders: (sha256) => listAddresses(db, sha256) }
      : {}),
  }
}
