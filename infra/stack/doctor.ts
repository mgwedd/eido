// `pnpm stack:doctor` and the checks before a start (ADR 0025). What a person reads comes from the
// features' own declarations in @eido/schemas, the same words the app shows; this file adds only
// how a terminal says them. The facts come from this Mac (facts/) and, when the gate answers on its
// control socket, from the gate and core. It works with nothing running, and it changes nothing
// unless `--fix` is given.
import {
  FEATURES,
  problems,
  type Fact,
  type MacPane,
  type Problem,
  type SetupAction,
} from "@eido/schemas"

import type { HostFacts } from "./facts/index.ts"
import type { Found } from "./facts/probe.ts"

const FIX = "pnpm stack:doctor --fix"

const PANES: Record<MacPane, string> = {
  automation: "Privacy & Security > Automation",
  calendars: "Privacy & Security > Calendars",
  contacts: "Privacy & Security > Contacts",
  reminders: "Privacy & Security > Reminders",
  "full-disk-access": "Privacy & Security > Full Disk Access",
  "login-items": "General > Login Items & Extensions",
  filevault: "Privacy & Security > FileVault",
  storage: "General > Storage",
}

/** The one next step in a line: a command to paste, or where to press. */
export function stepLine(action: SetupAction): string {
  switch (action.kind) {
    case "terminal":
      return `${action.label}: ${action.command}`
    case "repair":
      return `${action.label}: ${FIX}`
    case "link":
      return `${action.label}: ${action.url}`
    case "mac":
      // A pane named like the thing itself has nothing to switch on.
      return action.pane === "storage"
        ? `${action.label}: System Settings > ${PANES.storage}`
        : `On this Mac, System Settings > ${PANES[action.pane]}: turn on ${action.where}`
    case "open":
    case "setting":
      return `In eido: ${action.label}`
  }
}

/** The command alone, for the last line; any other step is said in full. */
const nextStep = (action: SetupAction): string => {
  switch (action.kind) {
    case "terminal":
      return action.command
    case "repair":
      return FIX
    default:
      return stepLine(action)
  }
}

export type Diagnosis = {
  problems: Problem[]
  facts: readonly Fact[]
  /** What was seen for a check, with paths and codes. */
  technical: ReadonlyMap<string, string>
  /** Checks that could not be made at all, each with why. */
  unchecked: readonly string[]
  /**
   * Whether the gate and core were heard too. `out-of-reach`: they run under an account of their own
   * (the plane split), so this command cannot ask them and only the app can.
   */
  connections: "checked" | "no-answer" | "out-of-reach"
}

/** What the gate and core said, or why nothing was heard from them. */
export type Heard =
  readonly Fact[] | Exclude<Diagnosis["connections"], "checked">

export function diagnose(host: HostFacts, gate: Heard): Diagnosis {
  const heard = typeof gate === "string" ? [] : gate
  // The Mac's own answer wins: the gate cannot see the Mac better than the Mac does.
  const facts = [...heard, ...host.found.map((found) => found.fact)]
  return {
    problems: problems(FEATURES, facts),
    facts,
    technical: new Map(
      host.found.flatMap(({ fact, technical }) =>
        technical === undefined ? [] : [[fact.check, technical] as const]
      )
    ),
    unchecked: host.unchecked,
    connections: typeof gate === "string" ? gate : "checked",
  }
}

const plural = (count: number, one: string): string =>
  `${count} ${one}${count === 1 ? "" : "s"}`

/** The first line: how many problems, and whether one of them stops eido. */
function headline(found: readonly Problem[]): string {
  const stops = found.filter(({ level }) => level === "stop").length
  const count = found.filter(({ level }) => level !== "note").length
  if (count === 0) return "eido is fine. Nothing needs you."
  if (stops === 0) return `${plural(count, "problem")}. None stops eido.`
  if (count === 1) return "1 problem, and it stops eido."
  return `${plural(count, "problem")}. ${stops === 1 ? "The first one stops" : `The first ${stops} stop`} eido.`
}

const NOT_HEARD = {
  "no-answer":
    "eido did not answer, so its connections were not checked. Run this again once it runs.",
  "out-of-reach":
    "On this Mac eido's connections can only be checked in the app, under Health.",
} as const

const INDENT = "   "

/** The terminal's report, one string for each line. */
export function reportLines(
  diagnosis: Diagnosis,
  options: { details: boolean }
): string[] {
  const { technical } = diagnosis
  const lines = [headline(diagnosis.problems)]
  const detail = (check: string): string[] => {
    const text = options.details ? technical.get(check) : undefined
    return text === undefined ? [] : [`${INDENT}(${check}: ${text})`]
  }
  const needsYou = diagnosis.problems.filter(({ level }) => level !== "note")
  const notes = diagnosis.problems.filter(({ level }) => level === "note")
  for (const [index, problem] of needsYou.entries())
    lines.push(
      "",
      `${index + 1}. ${problem.says}`,
      ...(problem.means === undefined ? [] : [`${INDENT}${problem.means}`]),
      ...detail(problem.check),
      ...(problem.fix === undefined
        ? []
        : [`${INDENT}${stepLine(problem.fix)}`])
    )
  if (notes.length > 0)
    lines.push(
      "",
      "Worth knowing:",
      ...notes.flatMap((note) => [
        `- ${note.says}${note.means === undefined ? "" : ` ${note.means}`}`,
        ...detail(note.check),
      ])
    )
  if (diagnosis.connections !== "checked")
    lines.push("", NOT_HEARD[diagnosis.connections])
  if (options.details) {
    const shown = new Set(diagnosis.problems.map(({ check }) => check))
    const fine = diagnosis.facts.filter(({ check }) => !shown.has(check))
    lines.push(
      "",
      "Everything else:",
      ...fine.map(({ check, code }) => {
        const text = technical.get(check)
        return `- ${check}: ${code}${text === undefined ? "" : ` (${text})`}`
      }),
      ...diagnosis.unchecked.map((why) => `- not checked: ${why}`)
    )
  } else if (diagnosis.unchecked.length > 0)
    lines.push(
      "",
      `${plural(diagnosis.unchecked.length, "check")} could not be made; --details says why.`
    )
  const next = diagnosis.problems.find(({ fix }) => fix !== undefined)?.fix
  lines.push("", `Next: ${next === undefined ? "nothing" : nextStep(next)}`)
  return lines
}

/** The report for programs (`--json`): the same words, ids and next steps. */
export const reportJson = (
  diagnosis: Diagnosis,
  options: { details: boolean }
): object => ({
  stops: diagnosis.problems.some(({ level }) => level === "stop"),
  problems: diagnosis.problems.map((problem) => ({
    ...problem,
    ...(options.details
      ? { technical: diagnosis.technical.get(problem.check) }
      : {}),
  })),
  facts: diagnosis.facts,
  connections: diagnosis.connections === "checked" ? "checked" : "not-checked",
  unchecked: diagnosis.unchecked,
})

/**
 * What stops a start, each said in the declared words with what was seen under it. The login agent's
 * boot is read back from its log by its first `FAIL` line (cli.ts, `waitForAgentBoot`).
 */
export const blockingLines = (blocking: readonly Found[]): string[] =>
  blocking.flatMap(({ fact, technical }) =>
    problems(FEATURES, [fact]).flatMap((problem) => [
      `FAIL: ${problem.says}${problem.means === undefined ? "" : ` ${problem.means}`}`,
      ...(technical === undefined ? [] : [`      ${fact.check}: ${technical}`]),
      ...(problem.fix === undefined ? [] : [`      ${stepLine(problem.fix)}`]),
    ])
  )
