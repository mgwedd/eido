// What a version changes, in words, read from the mirror before the owner decides. Nothing of the
// new version is run for this: its files are read as data, checked and capped.
import {
  FEATURES,
  validateWhatsNew,
  type SetupFeature,
  type WhatsNew,
} from "@eido/schemas"

import type { Found } from "./history.ts"
import type { Source } from "./source.ts"

export const WHATS_NEW = "whats-new"
/** Every step of the guided setup with its version, written from `FEATURES` by `pnpm`'s check. */
export const STEPS_FILE = "steps.json"
/** The files that hold the databases' migrations. A change in one is taken for a new migration. */
export const MIGRATION_FILES = [
  "packages/gate/src/internal/control-db.ts",
  "packages/core/src/index/schema.ts",
  "packages/core/src/ledger/migration.ts",
] as const
/** What a change to means the model's server has to start again. */
export const MODEL_FILES = ["infra/llama", "infra/model.lock"] as const

const MAX_NEWS = 40
const MAX_DETAILS = 200
const MAX_STEPS = 12
const NEWS_BYTES = 8 * 1024
const STEPS_BYTES = 256 * 1024

// Control characters, and the marks that make text read in another order than it is written.
const UNSEEN = /[\p{Cc}\p{Cf}\u2028\u2029]+/gu
export const plain = (text: string, max: number): string =>
  [...text.replace(UNSEEN, " ").replace(/\s+/g, " ").trim()]
    .slice(0, max)
    .join("")
    .trim()

/** `fix(gate): say why (#12)` as `Say why`. */
export function detailOf(subject: string): string {
  const text = plain(subject, 1000)
    .replace(/^[a-z]+(?:\([^)]*\))?!?: */, "")
    .replace(/(?: *\(#\d+\))+$/, "")
  return plain(text.charAt(0).toUpperCase() + text.slice(1), 200)
}

export type StepNote = {
  /** `<feature>/<step>` */
  step: string
  version: number
  title: string
  only?: { platform?: string; plane?: string }
}

/** What `whats-new/steps.json` holds for `features`. */
export const stepNotes = (features: readonly SetupFeature[]): StepNote[] =>
  features.flatMap((feature) =>
    feature.steps.map((step) => ({
      step: `${feature.id}/${step.id}`,
      version: step.version,
      title: step.title,
      ...(step.only === undefined ? {} : { only: { ...step.only } }),
    }))
  )

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The step notes in `text`; none when it is missing or not what this code knows. */
export function parseSteps(text: string | undefined): StepNote[] {
  let value: unknown
  try {
    value = JSON.parse(text ?? "")
  } catch {
    return []
  }
  if (!Array.isArray(value)) return []
  return (value as unknown[]).flatMap((entry) => {
    if (!isRecord(entry)) return []
    const { step, version, title, only } = entry
    if (
      typeof step !== "string" ||
      typeof version !== "number" ||
      typeof title !== "string" ||
      plain(title, 200) === ""
    )
      return []
    const limits = isRecord(only) ? only : {}
    return [
      {
        step,
        version,
        title: plain(title, 200),
        only: {
          ...(typeof limits["platform"] === "string"
            ? { platform: limits["platform"] }
            : {}),
          ...(typeof limits["plane"] === "string"
            ? { plane: limits["plane"] }
            : {}),
        },
      },
    ]
  })
}

/** What the owner did about a step, from the supervisor's `setup.json`. */
export type StepDone = { step: string; version: number; state: string }

/**
 * What will be asked of the owner after the update: steps they did that have a newer version, and
 * new steps of features they set up. `known` is every step the running version has.
 */
export function macSteps(input: {
  target: readonly StepNote[]
  known: readonly StepNote[]
  done: readonly StepDone[]
  install: { platform: string; plane: string }
}): string[] {
  const did = new Map(input.done.map((record) => [record.step, record]))
  const known = new Set(input.known.map(({ step }) => step))
  const used = new Set(
    input.done
      .filter(({ state }) => state === "done")
      .map(({ step }) => step.split("/")[0])
  )
  return input.target
    .filter(
      ({ only }) =>
        (only?.platform ?? input.install.platform) === input.install.platform &&
        (only?.plane ?? input.install.plane) === input.install.plane
    )
    .filter(({ step, version }) => {
      const record = did.get(step)
      if (record !== undefined)
        return record.state === "done" && record.version < version
      return !known.has(step) && used.has(step.split("/")[0])
    })
    .map(({ title }) => title)
    .slice(0, MAX_STEPS)
}

/** The news the running version does not have, newest file name first. */
export async function newsBetween(
  source: Pick<Source, "names" | "file">,
  from: string,
  to: string
): Promise<WhatsNew[]> {
  const had = new Set(await source.names(from, WHATS_NEW))
  const names = (await source.names(to, WHATS_NEW))
    .filter(
      (name) =>
        !had.has(name) &&
        name !== STEPS_FILE &&
        /^[a-z0-9][a-z0-9._-]*\.json$/.test(name)
    )
    .sort()
    .reverse()
    .slice(0, MAX_NEWS)
  const news: WhatsNew[] = []
  for (const name of names) {
    const text = await source.file(to, `${WHATS_NEW}/${name}`, NEWS_BYTES)
    let value: unknown
    try {
      value = JSON.parse(text ?? "")
    } catch {
      continue
    }
    const checked = validateWhatsNew(value)
    if (!checked.ok) continue
    const entry = {
      ...checked.value,
      title: plain(checked.value.title, 80),
      text: plain(checked.value.text, 300),
    }
    if (entry.title !== "" && entry.text !== "") news.push(entry)
  }
  return news
}

/** Everything the owner is shown about going from `from` to `to`. */
export async function describe(
  source: Pick<Source, "names" | "file" | "subjects" | "differs">,
  from: string,
  to: string,
  person: {
    done: readonly StepDone[]
    install: { platform: string; plane: string }
  }
): Promise<Omit<Found, "testsNotRun">> {
  const subjects = (await source.subjects(from, to))
    .map(detailOf)
    .filter((line) => line !== "")
  const target = parseSteps(
    await source.file(to, `${WHATS_NEW}/${STEPS_FILE}`, STEPS_BYTES)
  )
  const node = nodeNeeded(await source.file(to, "package.json", STEPS_BYTES))
  return {
    from,
    commit: to,
    news: await newsBetween(source, from, to),
    details: subjects.slice(0, MAX_DETAILS),
    more: Math.min(Math.max(subjects.length - MAX_DETAILS, 0), 100_000),
    databaseChanges: await source.differs(from, to, MIGRATION_FILES),
    macSteps: macSteps({ target, known: stepNotes(FEATURES), ...person }),
    ...(node === undefined ? {} : { node }),
  }
}

/** `engines.node` of a package.json. */
export function nodeNeeded(packageJson: string | undefined): string | undefined {
  try {
    const value: unknown = JSON.parse(packageJson ?? "")
    const engines = isRecord(value) ? value["engines"] : undefined
    const node = isRecord(engines) ? engines["node"] : undefined
    return typeof node === "string" ? node : undefined
  } catch {
    return undefined
  }
}
