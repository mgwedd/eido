import {
  validateGateSetup,
  type GateSetup,
  type SetupActionView,
  type SetupRecordRequest,
  type SetupRepairRequest,
} from "@eido/schemas"
import { anyJson, callGate, type GateOutcome } from "@/lib/admin/gate"
import { callElevated, type ElevatedResult } from "@/lib/owner-settings"

// The guided setup and the doctor are both drawn from one answer of the gate, whose words are
// final. What was done or left for later is kept on the Mac, so nothing here has to be remembered
// between visits: this file only decides which step is on screen.

export type SetupFeature = GateSetup["features"][number]
export type SetupStep = SetupFeature["steps"][number]
export type SetupProblem = GateSetup["problems"][number]
export type SettingAction = Extract<SetupActionView, { kind: "setting" }>

export const loadSetup = (
  signal: AbortSignal
): Promise<GateOutcome<GateSetup>> =>
  callGate("/setup", validateGateSetup, { signal })

/**
 * The same answer for the guided setup. What was done is kept by the part that runs eido, so while
 * that is down every step would look undone: such an answer counts as none.
 */
export async function loadSteps(
  signal: AbortSignal
): Promise<GateOutcome<GateSetup>> {
  const outcome = await loadSetup(signal)
  return outcome.kind === "ok" && outcome.value.mac === "not-answering"
    ? { kind: "refused", status: 503, code: "supervisor_unavailable" }
    : outcome
}

export const recordStep = (
  body: SetupRecordRequest
): Promise<GateOutcome<unknown>> =>
  callGate("/setup/records", anyJson, { body })

/** Starts something again on the Mac; asks for the passkey first when the session needs it. */
export const askRepair = (
  repair: SetupRepairRequest["repair"]
): Promise<ElevatedResult<unknown>> =>
  callElevated("/setup/repairs", anyJson, { repair })

/** Writes settings on the Mac; asks for the passkey first when the session needs it. */
export const saveSettings = (
  set: readonly { key: string; value: string }[]
): Promise<ElevatedResult<unknown>> =>
  callElevated("/setup/settings", anyJson, { set })

/** A step with the feature it belongs to. `key` is how the Mac names it. */
export type StepAt = { key: string; feature: SetupFeature; step: SetupStep }

const stepsOf = (feature: SetupFeature): StepAt[] =>
  feature.steps.map((step) => ({
    key: `${feature.id}/${step.id}`,
    feature,
    step,
  }))

export const findStep = (setup: GateSetup, key: string): StepAt | undefined =>
  setup.features.flatMap(stepsOf).find((at) => at.key === key)

/** What this person has to look at: what eido needs first, then the order of the features. */
export function forPerson(setup: GateSetup): StepAt[] {
  const all = setup.forYou.flatMap((key) => findStep(setup, key) ?? [])
  return [
    ...all.filter((at) => at.feature.needed),
    ...all.filter((at) => !at.feature.needed),
  ]
}

/** The order a feature's open steps are done in; a step left for later comes back last. */
const RANK = { changed: 0, todo: 1, skipped: 3, done: 4 } as const
const rank = ({ step }: StepAt): number =>
  step.state === "todo" && step.optional ? 2 : RANK[step.state]

export function openSteps(feature: SetupFeature): StepAt[] {
  return stepsOf(feature)
    .filter(({ step }) => step.state !== "done")
    .sort((a, b) => rank(a) - rank(b))
}

/**
 * Where the person is. `within` is what they are working through: "you" for what the Mac says
 * needs them, or one feature. `key` is the step on screen, or null for the list.
 */
export type Position = {
  within: string
  key: string | null
  /** Brought back with Back, so it stays on screen though it may be done. */
  back: boolean
  /** Left or ticked in this visit; the Mac may not have written it down yet. */
  passed: readonly string[]
  /** The steps shown before this one, the latest last. */
  trail: readonly string[]
  /** What just happened, for the live region. */
  said: string
}

const YOU = "you"

function nextKey(
  setup: GateSetup,
  within: string,
  passed: readonly string[]
): string | null {
  const feature = setup.features.find(({ id }) => id === within)
  const left = feature === undefined ? forPerson(setup) : openSteps(feature)
  return left.find(({ key }) => !passed.includes(key))?.key ?? null
}

/** Opens one feature at its next step, or, with none named, what needs this person. */
export function startAt(setup: GateSetup, feature?: string): Position {
  const known = setup.features.some(({ id }) => id === feature)
  const within = feature !== undefined && known ? feature : YOU
  return {
    within,
    key: nextKey(setup, within, []),
    back: false,
    passed: [],
    trail: [],
    said: "",
  }
}

const titleAt = (setup: GateSetup, key: string | null): string =>
  key === null ? "" : (findStep(setup, key)?.step.title ?? "")

/** Goes on from the step on screen. */
export function goOn(
  setup: GateSetup,
  at: Position,
  how: "done" | "later" | "next"
): Position {
  if (at.key === null) return at
  const passed = [...at.passed, at.key]
  const key = nextKey(setup, at.within, passed)
  const first = { done: "Done. ", later: "Left for later. ", next: "" }[how]
  return {
    ...at,
    key,
    back: false,
    passed,
    trail: [...at.trail, at.key],
    said:
      key === null
        ? `${first}Nothing left here.`
        : `${first}Next: ${titleAt(setup, key)}.`,
  }
}

/** The step shown before, or the list when there was none. */
export function goBack(setup: GateSetup, at: Position): Position {
  const key = at.trail.at(-1) ?? null
  return {
    ...at,
    key,
    back: key !== null,
    passed: at.passed.filter((passed) => passed !== key),
    trail: at.trail.slice(0, -1),
    said: key === null ? "All features." : `${titleAt(setup, key)}.`,
  }
}

/**
 * Takes in a new answer from the Mac. The step on screen stays while it is open, whatever else
 * moved, so nobody is pulled away from what they are typing. Once its check passes, or it is gone,
 * the next one comes by itself.
 */
export function takeIn(setup: GateSetup, at: Position): Position {
  if (at.key === null || at.back) return at
  const shown = findStep(setup, at.key)
  if (shown === undefined) return startAt(setup, at.within)
  return shown.step.state === "done" ? goOn(setup, at, "done") : at
}

/** The value typed for each field, checked for being there at all; the Mac checks the rest. */
export function readFields(
  fields: SettingAction["settings"],
  typed: Readonly<Record<string, string>>
):
  | { ok: true; set: { key: string; value: string }[] }
  | { ok: false; problems: Record<string, string> } {
  const set = fields.map(({ key, value }) => ({
    key,
    value: value ?? (typed[key] ?? "").trim(),
  }))
  const empty = set.filter(({ value }) => value === "")
  return empty.length === 0
    ? { ok: true, set }
    : {
        ok: false,
        problems: Object.fromEntries(
          empty.map(({ key }) => [key, "Fill this in."])
        ),
      }
}

/**
 * Puts the Mac's reason for refusing a value under its field, with the field's own label in place
 * of the setting's name. Undefined when the reason names none of them.
 */
export function refusedField(
  fields: SettingAction["settings"],
  message: string
): Record<string, string> | undefined {
  // The longest name first, so one that starts like another is not taken for it.
  const named = [...fields]
    .sort((a, b) => b.key.length - a.key.length)
    .find(({ key }) => message.includes(key))
  if (named === undefined) return undefined
  const reason = message
    .slice(message.indexOf(named.key))
    .replaceAll(named.key, named.ask ?? "This")
    .replace(/\.$/, "")
  return { [named.key]: `${reason}.` }
}

/** Ticks and Later: the line when the gate did not take one. Null when it did. */
export function refusalLine(outcome: GateOutcome<unknown>): string | null {
  switch (outcome.kind) {
    case "ok":
      return null
    case "unreachable":
      return "eido did not answer. Nothing changed."
    case "expired":
    case "step-up":
      return "You are signed out. Sign in, then try again."
    case "refused":
      return outcome.message === undefined
        ? "The Mac did not do that. Nothing changed."
        : `Not done: ${outcome.message.replace(/\.$/, "")}.`
    default:
      // A 2xx whose answer has no readable body: it was taken.
      return null
  }
}

/** What the doctor has to say: what blocks first, and what is only worth knowing apart. */
export function sortProblems(setup: GateSetup): {
  wrong: SetupProblem[]
  notes: SetupProblem[]
} {
  return {
    wrong: [
      ...setup.problems.filter(({ level }) => level === "stop"),
      ...setup.problems.filter(({ level }) => level === "warn"),
    ],
    notes: setup.problems.filter(({ level }) => level === "note"),
  }
}
