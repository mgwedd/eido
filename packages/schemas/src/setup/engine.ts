// Works out what to show from the features, what is true now (facts) and what the person already
// did (records). The same function serves a first install, a feature turned on later and the days
// after an update; there is no separate wizard state to get out of step with the Mac.
import type {
  CheckWords,
  Fact,
  SettingField,
  SetupAction,
  SetupCheck,
  SetupFeature,
  SetupFor,
  SetupStep,
  StepRecord,
} from "./model"

/**
 * done: proved by a check, or ticked. changed: done before, at an older version. todo: not done.
 * skipped: left for later by the person; it is offered in the feature and never counted as open.
 */
export type StepState = "done" | "changed" | "todo" | "skipped"

export type StepView = {
  id: string
  version: number
  title: string
  state: StepState
  how?: string
  tip?: string
  opens?: readonly string[]
  /** What is new about it for this person, who used the feature before. */
  changed?: string
  optional: boolean
  action: SetupAction
  /** The person says when it is done: nothing can prove it, or it changed and has to be looked at. */
  ticks: boolean
}

export type FeatureView = {
  id: string
  title: string
  group: SetupFeature["group"]
  needed: boolean
  tip: string
  /**
   * on: every step that is not optional is done or was left for later. part: some still are to do.
   * off: none is done.
   */
  state: "on" | "part" | "off"
  /** The step to do now: the first changed one, else the first that is not done. */
  next?: string
  steps: StepView[]
}

export type Problem = {
  check: string
  code: string
  feature: string
  title: string
  level: "stop" | "warn" | "note"
  says: string
  means?: string
  fix?: SetupAction
}

export type SetupInstall = {
  platform: "darwin" | "win32" | "linux"
  plane: "single" | "split"
}

const stepKey = (feature: string, step: string): string => `${feature}/${step}`

const fits = (only: SetupFor | undefined, install: SetupInstall): boolean =>
  (only?.platform === undefined || only.platform === install.platform) &&
  (only?.plane === undefined || only.plane === install.plane)

/** Whether the step came to its feature after people had set that up. */
const isAdded = ({ version, changed }: SetupStep): boolean =>
  version === 1 && changed !== undefined

/** Whether the step's check says yes or no. Undefined: nothing can prove it, or nobody answered. */
function proofOf(
  step: SetupStep,
  facts: ReadonlyMap<string, Fact>
): boolean | undefined {
  if (step.done === undefined) return undefined
  const code = facts.get(step.done.check)?.code
  if (code !== undefined && step.done.codes.includes(code)) return true
  return code === undefined || step.ticks === true ? undefined : false
}

function stateOf(
  step: SetupStep,
  record: StepRecord | undefined,
  proof: boolean | undefined
): StepState {
  // An older record always brings the step back, even when its check passes: a version is raised
  // only when the person has to look again.
  if (record?.state === "done" && record.version < step.version)
    return "changed"
  if (proof === true) return "done"
  // Left for later stays left, whatever its version: it never was news to this person.
  if (record?.state === "skipped") return "skipped"
  // A check that did not answer takes nothing back; one that says no does.
  return record !== undefined && proof === undefined ? "done" : "todo"
}

const doneOnce = (records: readonly StepRecord[]): ReadonlySet<string> =>
  new Set(
    records.filter(({ state }) => state === "done").map(({ step }) => step)
  )

const byCheck = (facts: readonly Fact[]): Map<string, Fact> =>
  new Map(facts.map((fact) => [fact.check, fact]))

export function featureViews(
  features: readonly SetupFeature[],
  facts: readonly Fact[],
  records: readonly StepRecord[],
  install: SetupInstall
): FeatureView[] {
  const known = byCheck(facts)
  const did = new Map(records.map((record) => [record.step, record]))
  return features.flatMap((feature) => {
    const found = feature.steps
      .filter((step) => fits(step.only, install))
      .map((step) => {
        const record = did.get(stepKey(feature.id, step.id))
        return { step, state: stateOf(step, record, proofOf(step, known)) }
      })
    // Only who had finished the feature before a step was added gets that step as news.
    const before = found.filter(({ step }) => !step.optional && !isAdded(step))
    const finished =
      before.some(({ state }) => state === "done" || state === "changed") &&
      before.every(({ state }) => state !== "todo")
    const steps = found.map(({ step, state }): StepView => {
      const isNews =
        state === "changed" || (state === "todo" && isAdded(step) && finished)
      return {
        id: step.id,
        version: step.version,
        title: step.title,
        state,
        ...(step.how === undefined ? {} : { how: step.how }),
        ...(step.tip === undefined ? {} : { tip: step.tip }),
        ...(step.opens === undefined ? {} : { opens: step.opens }),
        ...(isNews && step.changed !== undefined
          ? { changed: step.changed }
          : {}),
        optional: step.optional === true,
        action: step.action,
        ticks:
          step.done === undefined || step.ticks === true || state === "changed",
      }
    })
    if (steps.length === 0) return []
    const must = steps.filter((step) => !step.optional)
    const counted = must.length === 0 ? steps : must
    const isDone = (step: StepView) =>
      step.state === "done" || step.state === "changed"
    const state = !counted.some(isDone)
      ? "off"
      : counted.some((step) => step.state === "todo")
        ? "part"
        : "on"
    const next =
      steps.find((step) => step.state === "changed") ??
      must.find((step) => step.state === "todo") ??
      steps.find((step) => step.state === "todo")
    return [
      {
        id: feature.id,
        title: feature.title,
        group: feature.group,
        needed: feature.needed === true,
        tip: feature.tip,
        state,
        ...(next === undefined ? {} : { next: next.id }),
        steps,
      },
    ]
  })
}

/**
 * The steps to write down as done without asking: proved by a check and never recorded. That is how
 * an install from before the guided setup is taken over, and how a step done in Terminal is noticed.
 */
export function newlyProved(
  features: readonly SetupFeature[],
  facts: readonly Fact[],
  records: readonly StepRecord[],
  install: SetupInstall,
  at: string
): StepRecord[] {
  const known = byCheck(facts)
  const did = new Map(records.map((record) => [record.step, record]))
  return features.flatMap((feature) =>
    feature.steps
      .filter(
        (step) => fits(step.only, install) && proofOf(step, known) === true
      )
      .flatMap((step): StepRecord[] => {
        const key = stepKey(feature.id, step.id)
        const record = did.get(key)
        const settled =
          record !== undefined &&
          (record.state === "done" || record.version > step.version)
        return settled
          ? []
          : [{ step: key, version: step.version, state: "done", at }]
      })
  )
}

/**
 * What the person has to look at, one after the other: steps that changed or were added to what
 * they use, and steps never done of what eido needs. A feature begun and never finished is not in
 * it, nor one never turned on: those stand in the list, for whoever looks. A step done once whose
 * check says no now is left out too: that is a problem, or a choice they made.
 */
export function forYou(
  views: readonly FeatureView[],
  records: readonly StepRecord[]
): { feature: FeatureView; step: StepView }[] {
  const once = doneOnce(records)
  return views.flatMap((feature) =>
    feature.steps
      .filter(
        (step) =>
          step.state === "changed" ||
          (step.state === "todo" &&
            !step.optional &&
            !once.has(stepKey(feature.id, step.id)) &&
            (feature.needed || step.changed !== undefined))
      )
      .map((step) => ({ feature, step }))
  )
}

const LEVELS = { stop: 0, warn: 1, note: 2 } as const

/** The words with the detail in place. Without one, the sentences that need it are left out. */
function fill(text: string, detail: string | undefined): string {
  if (detail !== undefined) return text.replaceAll("{detail}", detail)
  const rest = text
    .split(/(?<=[.?!]) /)
    .filter((sentence) => !sentence.includes("{detail}"))
    .join(" ")
  return rest === "" ? text.replaceAll("{detail}", "unknown") : rest
}

/** An answer from a newer or older part of eido, for which this version has no words. */
const UNKNOWN: CheckWords = {
  level: "warn",
  says: "One part of eido gave an answer this version does not know.",
  means: "Parts of eido may be on different versions.",
  fix: {
    kind: "terminal",
    label: "Bring them together",
    command: "pnpm stack:update",
  },
}

/** The words for what is so now, or undefined while nothing reported on this check. */
function wordsFor(
  check: SetupCheck,
  known: ReadonlyMap<string, Fact>
): CheckWords | undefined {
  const code = known.get(check.id)?.code
  if (code === undefined) return undefined
  return Object.hasOwn(check.codes, code) ? check.codes[code] : UNKNOWN
}

/** The words for one fact, its detail filled in; undefined for a check or answer not known here. */
export function wordsOf(
  features: readonly SetupFeature[],
  { check: id, code, detail }: Fact
): CheckWords | undefined {
  const check = features
    .flatMap(({ checks }) => checks)
    .find((known) => known.id === id)
  const words =
    check !== undefined && Object.hasOwn(check.codes, code)
      ? check.codes[code]
      : undefined
  return words === undefined
    ? undefined
    : {
        ...words,
        says: fill(words.says, detail),
        ...(words.means === undefined
          ? {}
          : { means: fill(words.means, detail) }),
      }
}

/**
 * The problems: what does not work before what will stop working and what is only worth knowing;
 * then what eido needs, then the list's order. One whose cause is in the list is left out, and so
 * is a note about something that is not set up at all. Without `records`, as in the terminal, a step
 * counts as never done.
 */
export function problems(
  features: readonly SetupFeature[],
  facts: readonly Fact[],
  records: readonly StepRecord[] = []
): Problem[] {
  const known = byCheck(facts)
  const once = doneOnce(records)
  const neverDone = ({ id, steps }: SetupFeature, fix: SetupAction): boolean =>
    steps.some(
      (step) =>
        JSON.stringify(step.action) === JSON.stringify(fix) &&
        !once.has(stepKey(id, step.id))
    )
  const levels = new Map(
    features.flatMap((feature) =>
      feature.checks.map(
        (check) => [check.id, wordsFor(check, known)?.level] as const
      )
    )
  )
  const explained = (check: SetupCheck, level: keyof typeof LEVELS): boolean =>
    (check.after ?? []).some((cause) => {
      const why = levels.get(cause)
      if (why === "off") return level === "note"
      return (why === "stop" || why === "warn") && LEVELS[why] <= LEVELS[level]
    })
  const found: { rank: readonly number[]; problem: Problem }[] = []
  for (const [order, feature] of features.entries())
    for (const check of feature.checks) {
      const fact = known.get(check.id)
      const words = wordsFor(check, known)
      if (fact === undefined || words === undefined) continue
      if (words.level === "ok" || words.level === "off") continue
      if (explained(check, words.level)) continue
      const level =
        words.unfinished === true &&
        words.fix !== undefined &&
        neverDone(feature, words.fix)
          ? "note"
          : words.level
      found.push({
        rank: [LEVELS[level], feature.needed === true ? 0 : 1, order],
        problem: {
          check: check.id,
          code: fact.code,
          feature: feature.id,
          title: feature.title,
          level,
          says: fill(words.says, fact.detail),
          ...(words.means === undefined
            ? {}
            : { means: fill(words.means, fact.detail) }),
          ...(words.fix === undefined ? {} : { fix: words.fix }),
        },
      })
    }
  return found
    .sort((a, b) => {
      for (const [index, left] of a.rank.entries()) {
        const right = b.rank[index] ?? 0
        if (left !== right) return left - right
      }
      return 0
    })
    .map(({ problem }) => problem)
}

/** Every setting a step or a fix can write. The gate and the Mac let the setup write no other. */
export const settingFields = (
  features: readonly SetupFeature[]
): readonly SettingField[] =>
  features
    .flatMap(({ steps, checks }): (SetupAction | undefined)[] => [
      ...steps.map(({ action }) => action),
      ...checks.flatMap(({ codes }) =>
        Object.values(codes).map(({ fix }) => fix)
      ),
    ])
    .flatMap((action) => (action?.kind === "setting" ? action.settings : []))
