import type {
  AccessConfirm,
  GateFileRoots,
  GateInferenceRoutes,
  GateMessagesAllowlist,
  GatePassSettings,
  GateProtonDriveSettings,
  GateSettingsTools,
} from "@eido/schemas"
import { canonicalize, sha256 } from "@/lib/approval/canonical"
import { anyJson, callGate, type GateOutcome } from "@/lib/admin/gate"
import { managerOf } from "@/lib/password-manager"

// Settings the owner signs whole, when a change only takes something away (ADR 0023): a folder, a
// conversation, a route, a tool or a key fewer. That needs no passkey, so the page asks for a tap.
// What the page thinks decides only what its button says. The gate checks again and refuses
// anything that opens something; the page then asks for the passkey after all.

/** The settings that can be narrowed, by the target their signature names, and their values. */
export type NarrowValues = {
  "file-roots": GateFileRoots
  "messages-conversations": GateMessagesAllowlist
  "inference-routes": GateInferenceRoutes
  "settings-tools": GateSettingsTools
  "proton-drive": GateProtonDriveSettings
  "proton-pass": GatePassSettings
}
export type NarrowTarget = keyof NarrowValues

const textOf = (value: unknown) => new TextDecoder().decode(canonicalize(value))

/** Whether every entry left is one of the old ones, exactly as it was. */
function subset(before: readonly unknown[], after: readonly unknown[]) {
  const kept = new Set(before.map(textOf))
  return after.every((entry) => kept.has(textOf(entry)))
}

/** The first bucket that fits a request wins, so taking one away can hand its requests on. */
function fewerRoutes(before: GateInferenceRoutes, after: GateInferenceRoutes) {
  const left = after.buckets.map(textOf)
  const kept = before.buckets.filter((bucket) => left.includes(textOf(bucket)))
  if (kept.map(textOf).join("\n") !== left.join("\n")) return false
  return before.buckets.every(
    (bucket, at) =>
      kept.includes(bucket) ||
      !before.buckets
        .slice(at + 1)
        .some(
          (later) =>
            kept.includes(later) &&
            later.kinds.some((kind) => bucket.kinds.includes(kind))
        )
  )
}

const STRICTNESS = { none: 0, "step-up": 1, signed: 2 } as const

/** Every old limit is still there and no looser, and a new one only turns a tool off. */
function tighterTools(before: GateSettingsTools, after: GateSettingsTools) {
  return (
    before.tools.every(({ name }) =>
      after.tools.some((tool) => tool.name === name)
    ) &&
    after.tools.every((tool) => {
      const old = before.tools.find(({ name }) => name === tool.name)
      if (old === undefined) return !tool.enabled
      return (
        !tool.enabled ||
        (old.enabled && STRICTNESS[tool.approval] >= STRICTNESS[old.approval])
      )
    })
  )
}

const NARROWER: {
  readonly [T in NarrowTarget]: (
    before: NarrowValues[T],
    after: NarrowValues[T]
  ) => boolean
} = {
  "file-roots": (before, after) => subset(before.roots, after.roots),
  "messages-conversations": (before, after) =>
    subset(before.conversations, after.conversations),
  "inference-routes": fewerRoutes,
  "settings-tools": tighterTools,
  "proton-drive": (before, after) => subset(before.folders, after.folders),
  "proton-pass": (before, after) =>
    managerOf(after) === managerOf(before) &&
    subset(before.keys, after.keys) &&
    (after.token === "remove" ||
      (after.token === "keep" &&
        after.tokenExpiresOn === before.tokenExpiresOn)),
}

/** How a change to one of these settings is confirmed: a tap when it only takes something away. */
export function changeStrength<T extends NarrowTarget>(
  target: T,
  before: NarrowValues[T] | undefined,
  after: NarrowValues[T]
): AccessConfirm {
  return before !== undefined && NARROWER[target](before, after)
    ? "tap"
    : "passkey"
}

/**
 * What a change names as the value it replaces: the hash of the one in force that its screen was
 * drawn from. The gate refuses the change as stale once another one is in force.
 */
export const settingHash = (inForce: unknown): Promise<string> =>
  sha256(canonicalize(inForce))

/**
 * Stores a value that only takes something away. `replaces` is the `settingHash` of the value in
 * force it was made from. Allowed folders and conversations go without it: their review shows the
 * whole list that is left, not only what changes.
 */
export function narrow<T extends NarrowTarget>(
  target: T,
  value: NarrowValues[T],
  replaces?: string
): Promise<GateOutcome<unknown>> {
  return callGate("/control/narrow", anyJson, {
    method: "POST",
    body: {
      target,
      value,
      ...(replaces === undefined ? {} : { replaces }),
    },
  })
}

/** Whether the gate refused because the change opens something, so it needs the passkey. */
export const opensAfterAll = (outcome: GateOutcome<unknown>): boolean =>
  outcome.kind === "refused" && outcome.code === "opens_access"

/** Whether the gate refused because what is in force is no longer what the change was made from. */
export const isStale = (outcome: GateOutcome<unknown>): boolean =>
  outcome.kind === "refused" && outcome.code === "stale"
