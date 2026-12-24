import type { DatabaseSync } from "node:sqlite"
import { fact } from "@eido/schemas"
import type { CheckCode, Fact } from "@eido/schemas"
import { apnsTokens } from "../apns-tokens"
import { controlStatus } from "../control-checkpoint"
import type { DenyReason } from "../control-checkpoint"
import { listPasskeys } from "../credentials"
import { APNS_KEY } from "../push-apns"
import { pushReliability } from "../push-reliability"
import { pushSubscriptions } from "../push-subscriptions"
import { hasRecoveryKey, pendingRecoveryWindow } from "../recovery"
import type { VaultKey } from "../vault/vault"
import type { Seen } from "./seen"
import type { Stored } from "./stored"

// Facts about what keeps eido the owner's: their passkeys, what they signed, the activity log and
// the alerts that reach their devices.

const DAY = new Intl.DateTimeFormat("en-US", {
  weekday: "long",
  month: "long",
  day: "numeric",
})
/** "Thursday, December 24", in the Mac's own time zone. */
export const dayOf = (at: number | string): string => DAY.format(new Date(at))

const DENIED: Readonly<Record<DenyReason, CheckCode<"vault.checkpoint">>> = {
  keychain_locked: "keychain-locked",
  store_unreadable: "store-unreadable",
  second_instance: "second-instance",
  checkpoint_write_failed: "checkpoint-write-failed",
  unsupported_transaction: "unsupported-transaction",
  uninitialized: "uninitialized",
  store_malformed: "store-malformed",
  reverify_failed: "reverify-failed",
  control_state_mismatch: "control-state-mismatch",
  stale_generation: "stale-generation",
  unsigned_control_change: "unsigned-control-change",
}

/** Nothing with the test vault, where no checkpoint is kept. */
export function checkpointFacts(db: DatabaseSync): Fact[] {
  const status = controlStatus(db)
  if (!status.enforced) return []
  return [
    fact(
      "vault.checkpoint",
      status.denied === undefined ? "verified" : DENIED[status.denied]
    ),
  ]
}

/** The log is read from end to end at start and by the Activity page, never for this. */
export const activityFacts = (seen: Pick<Seen, "chain">): Fact[] => [
  fact(
    "activity.chain",
    seen.chain === undefined ? "not-checked" : seen.chain ? "whole" : "broken"
  ),
]

export function passkeyFacts(db: DatabaseSync, now: () => Date): Fact[] {
  const count = listPasskeys(db).filter(
    ({ revokedAt }) => revokedAt === null
  ).length
  const started = pendingRecoveryWindow(db, now)
  return [
    fact(
      "passkeys.count",
      count === 0 ? "none" : count === 1 ? "one" : "several"
    ),
    // Before the first passkey there is no recovery key to have.
    ...(started !== undefined
      ? [fact("passkeys.recovery", "started", dayOf(started.maturesAt))]
      : hasRecoveryKey(db)
        ? [fact("passkeys.recovery", "ready")]
        : count > 0
          ? [fact("passkeys.recovery", "none")]
          : []),
  ]
}

export async function alertFacts(input: {
  db: DatabaseSync
  seen: Pick<Seen, "alert" | "apnsKey">
  stored: Pick<Stored, "has">
  /** The key alerts are signed with; undefined while alerts are not set up. */
  key: VaultKey | undefined
  /** Whether the native app's alerts are set up. */
  apns: boolean
}): Promise<Fact[]> {
  const { db, seen, stored, key, apns } = input
  const enrolled = listPasskeys(db).some(
    ({ kind, revokedAt }) => kind === "device" && revokedAt === null
  )
  const app = fact("iphone.app", enrolled ? "enrolled" : "off")
  if (key === undefined)
    return [fact("alerts.sender", "off"), app, fact("iphone.alerts", "off")]
  const phones = apns ? apnsTokens(db).length : 0
  const devices = pushSubscriptions(db).length + phones
  const appKey = apns ? await stored.has(APNS_KEY) : undefined
  const senderKey = await stored.has(key)
  return [
    // A vault that cannot be read is no sign that the key is missing.
    ...(senderKey === undefined
      ? []
      : [fact("alerts.sender", senderKey ? "set" : "no-key")]),
    devices === 0
      ? fact("alerts.devices", "none")
      : fact(
          "alerts.devices",
          "on",
          devices === 1 ? "1 device" : `${String(devices)} devices`
        ),
    fact("alerts.delivery", delivery(db, seen.alert)),
    app,
    fact(
      "iphone.alerts",
      !apns || !enrolled
        ? "off"
        : appKey === false
          ? "no-key"
          : seen.apnsKey === false
            ? "refused"
            : phones === 0
              ? "no-device"
              : "on"
    ),
  ]
}

function delivery(
  db: DatabaseSync,
  last: Seen["alert"]
): CheckCode<"alerts.delivery"> {
  if (last === "later") return "retrying"
  if (last === "nobody") return "failing"
  return pushReliability(db).verdict === "fail" ? "unreliable" : "ok"
}
