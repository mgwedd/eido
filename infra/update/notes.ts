// What a version changes, in words, read from the mirror before the owner decides. Nothing of the
// new version is run for this: its files are read as data, checked and capped.
import {
  FEATURES,
  stepNotes,
  validateWhatsNew,
  type StepNote,
  type WhatsNew,
} from "@eido/schemas"

import { DATABASES } from "./databases.ts"
import type { Found } from "./history.ts"
import type { Source } from "./source.ts"

const WHATS_NEW = "whats-new"
/** Every step of the guided setup with its version (`scripts/setup-steps.ts` writes it). */
export const STEPS_FILE = "steps.json"
/** What a change to means the model's server has to start again. */
export const MODEL_FILES = ["infra/llama", "infra/model.lock"] as const

const MAX_NEWS = 40
const MAX_DETAILS = 200
const MAX_STEPS = 12
const NEWS_BYTES = 8 * 1024
const STEPS_BYTES = 256 * 1024

// Control characters, the marks that make text read in another order than it is written, and those
// that are drawn as nothing at all: with them a line can look like less than it says.
const UNSEEN =
  /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]+/gu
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

/** A step as a version's own file gives it: what it is limited to may be new to this code. */
export type ReadStep = Pick<
  StepNote,
  "step" | "version" | "title" | "optional"
> & {
  only?: { platform?: string; plane?: string }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The step notes in `text`; none when it is missing or not what this code knows. */
export function parseSteps(text: string | undefined): ReadStep[] {
  let value: unknown
  try {
    value = JSON.parse(text ?? "")
  } catch {
    return []
  }
  if (!Array.isArray(value)) return []
  return (value as unknown[]).flatMap((entry) => {
    if (!isRecord(entry)) return []
    const { step, version, title, optional, only } = entry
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
        ...(optional === true ? { optional } : {}),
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
 * new steps that features they set up cannot do without. `known` is every step the running version has.
 */
export function macSteps(input: {
  target: readonly ReadStep[]
  known: readonly ReadStep[]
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
    .filter(({ step, version, optional }) => {
      const record = did.get(step)
      if (record !== undefined)
        return record.state === "done" && record.version < version
      return (
        optional !== true && !known.has(step) && used.has(step.split("/")[0])
      )
    })
    .map(({ title }) => title)
    .slice(0, MAX_STEPS)
}

/** The day in a note's file name; none for a name without one. */
const dayOf = (name: string): string =>
  /^\d{4}-\d{2}-\d{2}/.exec(name)?.[0] ?? ""

/** The newest day first, and within a day by name: a number there says what the owner meets first. */
const inOrder = (a: string, b: string): number =>
  dayOf(b).localeCompare(dayOf(a)) || a.localeCompare(b)

/** The news the running version does not have, in the order the owner reads it. */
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
    .sort(inOrder)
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
    databaseChanges: await source.differs(
      from,
      to,
      DATABASES.flatMap(({ migrations }) => migrations)
    ),
    macSteps: macSteps({ target, known: stepNotes(FEATURES), ...person }),
    ...(node === undefined ? {} : { node }),
  }
}

/** `engines.node` of a package.json. */
export function nodeNeeded(
  packageJson: string | undefined
): string | undefined {
  try {
    const value: unknown = JSON.parse(packageJson ?? "")
    const engines = isRecord(value) ? value["engines"] : undefined
    const node = isRecord(engines) ? engines["node"] : undefined
    return typeof node === "string" ? node : undefined
  } catch {
    return undefined
  }
}
