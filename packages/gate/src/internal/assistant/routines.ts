import { MOST_DAYS_BEFORE } from "@eido/schemas"
import type { AccessAct, Intent } from "@eido/schemas"
import { decideStep } from "../decisions/places"
import { stepRules } from "../decisions/step-rules"
import {
  checkedContent,
  MOST_DECLINED,
  MOST_SUGGESTED,
  suggest,
} from "../routines/suggestions"
import type { RoutineContent, Suggested } from "../routines/suggestions"
import { routinesState } from "../routines/table"
import { emailOf, todoOf } from "../routines/words"
import { ArgumentError, isRecord, onlyKeys } from "./args"
import type { Args } from "./args"
import { chosenSender } from "./email"
import { turnBackRoutine } from "./turn-back"
import type { AssistantContext, ToolResult } from "./types"

// `propose_routine` (ADR 0028): a routine the assistant thinks the owner would want. It is only ever
// a suggestion. Nothing runs, and nothing is in force, until the owner turns it on, and what
// it then proposes is eido's own and asks as eido does.

export const ROUTINES_PER_HOUR = 10
const STEPS = ["email", "todo", "ask"]
const KEYS = ["name", "when", "steps", "alert", "ends"]

const DATE = { type: "string", description: "YYYY-MM-DD" }
const TIME = {
  type: "string",
  description: "HH:MM, 24 hours, the owner's time",
}
const PEOPLE = {
  type: "object",
  properties: {
    name: { type: "string", minLength: 1, maxLength: 80 },
    match: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      items: { type: "string" },
      description:
        "Bare mail addresses, or a company's own domain, in small letters",
    },
  },
  required: ["name", "match"],
  additionalProperties: false,
}
const STEP = { type: "integer", minimum: 1, maximum: 12 }
const ADDRESSES = {
  type: "array",
  maxItems: 10,
  items: { type: "string", minLength: 3, maxLength: 254 },
}
const oneOf = (
  does: string,
  name: string,
  more: object,
  required: string[]
) => ({
  type: "object",
  properties: { [does]: { const: name }, ...more },
  required: [does, ...required],
  additionalProperties: false,
})

export const ROUTINE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", minLength: 1, maxLength: 80 },
    when: {
      oneOf: [
        oneOf(
          "type",
          "time",
          {
            time: TIME,
            repeat: {
              oneOf: [
                oneOf(
                  "every",
                  "week",
                  {
                    days: {
                      type: "array",
                      minItems: 1,
                      maxItems: 7,
                      items: { type: "integer", minimum: 1, maximum: 7 },
                      description: "1 is Monday; all seven is every day",
                    },
                    step: STEP,
                  },
                  ["days", "step"]
                ),
                oneOf(
                  "every",
                  "month",
                  {
                    day: {
                      type: "integer",
                      minimum: 1,
                      maximum: 31,
                      description:
                        "In a shorter month, its last day; 31 is always the last",
                    },
                    step: STEP,
                  },
                  ["day", "step"]
                ),
              ],
              description:
                "step 1 is every week or month, 2 every other one, and so on from the date in from",
            },
            from: { ...DATE, description: "The first date, YYYY-MM-DD" },
            missed: {
              enum: ["once", "skip"],
              description:
                "What becomes of a run the Mac slept through: run once when it wakes, or skip it",
            },
          },
          ["time", "repeat", "missed"]
        ),
        oneOf(
          "type",
          "mail",
          {
            people: PEOPLE,
            answers: {
              type: "boolean",
              description: "Only mail that answers one the owner sent",
            },
          },
          ["answers"]
        ),
        oneOf(
          "type",
          "bill",
          {
            daysBefore: {
              type: "integer",
              minimum: 0,
              maximum: MOST_DAYS_BEFORE,
            },
            time: TIME,
          },
          ["daysBefore", "time"]
        ),
      ],
    },
    steps: {
      type: "array",
      minItems: 1,
      maxItems: 5,
      items: {
        oneOf: [
          oneOf(
            "do",
            "email",
            {
              account: {
                type: "string",
                description:
                  "gmail or proton-mail; needed only when the owner can send from both",
              },
              to: { ...ADDRESSES, minItems: 1 },
              cc: ADDRESSES,
              subject: { type: "string", minLength: 1, maxLength: 200 },
              body: { type: "string", minLength: 1, maxLength: 10_000 },
            },
            ["to", "subject", "body"]
          ),
          oneOf(
            "do",
            "todo",
            {
              title: { type: "string", minLength: 1, maxLength: 200 },
              notes: { type: "string", minLength: 1, maxLength: 2000 },
              dueInDays: { type: "integer", minimum: 0, maximum: 365 },
            },
            ["title"]
          ),
          oneOf(
            "do",
            "ask",
            { question: { type: "string", minLength: 1, maxLength: 500 } },
            ["question"]
          ),
        ],
      },
    },
    alert: {
      type: "boolean",
      description:
        "Whether eido alerts the owner when it has something to show",
    },
    ends: {
      oneOf: [
        oneOf("type", "date", { date: DATE }, ["date"]),
        oneOf(
          "type",
          "runs",
          { runs: { type: "integer", minimum: 1, maximum: 1000 } },
          ["runs"]
        ),
        oneOf("type", "mail", { people: PEOPLE }, ["people"]),
      ],
      description: "When it stops by itself; leave it out when it does not",
    },
  },
  required: ["name", "when", "steps", "alert"],
  additionalProperties: false,
}

const REFUSED: ToolResult = {
  outcome: "refused",
  message:
    "eido refused this routine: the owner does not let you ask for all that is in it",
}

/**
 * The steps with the account each email is sent from, as `propose_email` picks it. A party that may
 * do nothing about email is told nothing of the accounts.
 */
async function withAccounts(
  steps: unknown,
  context: AssistantContext,
  email: boolean
): Promise<{ ok: true; steps: unknown } | { ok: false; result: ToolResult }> {
  if (!Array.isArray(steps)) return { ok: true, steps }
  const all: readonly unknown[] = steps
  const filled: unknown[] = []
  for (const step of all) {
    if (isRecord(step) && !STEPS.some((own) => own === step["do"]))
      throw new ArgumentError(`each step must do one of ${STEPS.join(", ")}`)
    if (!isRecord(step) || step["do"] !== "email") {
      filled.push(step)
      continue
    }
    if (!email) return { ok: false, result: REFUSED }
    const { account } = step
    const sender = chosenSender(
      (await context.mailSenders?.()) ?? [],
      typeof account === "string" ? account : undefined
    )
    if ("outcome" in sender) return { ok: false, result: sender }
    filled.push({ ...step, account: account ?? sender.connector })
  }
  return { ok: true, steps: filled }
}

const DATES = { date: "2027-01-01", due: "2027-01-01" }

/**
 * Whether the owner's rules let this party ask for each change the routine would propose, and for
 * what starts or ends it: when a mail or a bill came says something of the owner's mail.
 */
function allowed(
  { when, steps, ends }: RoutineContent,
  context: AssistantContext,
  email: boolean,
  /** By step, whom the party knows only by a stand-in: the answer must not depend on who that is. */
  unseen: readonly (ReadonlySet<string> | undefined)[]
): boolean {
  const rules = stepRules(context.db)
  const may = (intent: Intent, place: number) =>
    decideStep(rules, context.party, intent, unseen[place]).act > 0
  if ((when.type !== "time" || ends?.type === "mail") && !email) return false
  return steps.every((step, place) => {
    if (step.do === "email") {
      const from = { connector: step.account, address: "" }
      return may(emailOf(step, DATES, from), place)
    }
    if (step.do === "todo") return may(todoOf(step, DATES), place)
    // What a question brings back is the owner's alone, but it is read from their mail.
    return step.do === "ask" && email
  })
}

const WAITS =
  "It waits in eido for the owner, who can change it before they turn it on. It does nothing until then, and it is no proposal, so proposal_status does not know it."

const NOT_KEPT: Readonly<
  Record<Extract<Suggested, { ok: false }>["why"], string>
> = {
  full: `${String(MOST_SUGGESTED)} routines you suggested already wait for the owner; ask them to look at those in eido first`,
  on: "the owner turned this same routine on already, so there is nothing to suggest",
  declined:
    "the owner turned this same routine down; ask them before you suggest it again",
  tired: `the owner turned down ${String(MOST_DECLINED)} suggested routines in the last 24 hours, so eido takes no more for now; do not suggest another before tomorrow`,
}

/** Keeps the routine as a suggestion for the owner to turn on. */
export async function proposeRoutine(
  args: Args,
  context: AssistantContext,
  /** The most this party may do about email, for anyone it could go to. */
  mostEmail: AccessAct
): Promise<ToolResult> {
  onlyKeys(args, KEYS)
  const { args: real, probe, byStandIn } = turnBackRoutine(args, context.people)
  // What the Mac keeps the assistant from, it cannot have eido do for it later either.
  const email = mostEmail > 0 && (context.surfaces?.includes("email") ?? true)
  const steps = await withAccounts(real["steps"], context, email)
  if (!steps.ok) return steps.result
  const probed = await withAccounts(probe["steps"], context, email)
  if (!probed.ok) return probed.result
  const tried = checkedContent({ ...probe, steps: probed.steps })
  if (!tried.ok) throw new ArgumentError(tried.problem.slice(0, 300))
  const checked = checkedContent({ ...real, steps: steps.steps })
  // What is wrong only with the person in it is not told: it would say something about them.
  if (!checked.ok)
    throw new ArgumentError("eido cannot suggest this with that stand-in")
  if (!allowed(checked.content, context, email, byStandIn?.unseen ?? []))
    return REFUSED
  const kept = suggest(
    context.db,
    context.party,
    checked.content,
    context.now(),
    new Set(
      routinesState(context.db).routines.map(({ routine }) => routine.id)
    ),
    byStandIn
  )
  if (!kept.ok) return { outcome: "refused", message: NOT_KEPT[kept.why] }
  return {
    outcome: "ok",
    value: {
      state: "suggested",
      ...(kept.again ? { duplicate: true } : {}),
      next: kept.again
        ? `This same routine was already suggested, so nothing new was kept. ${WAITS}`
        : WAITS,
    },
  }
}
