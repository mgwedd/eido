import { addDays, fillBlanks, validateIntent } from "@eido/schemas"
import type { BlankFacts, GateRoutine, GateRoutineStep } from "@eido/schemas"
import { plainAddress } from "../assistant/email-rules"
import { PROTON_CONNECTOR } from "../bridge/config"
import { GMAIL_CONNECTOR, gmailSendsExactly } from "../gmail-writers"
import type { MailSender } from "../mail-senders"
import { unseenProblem } from "../unseen"

// The owner's own words in a routine (ADR 0026), and the change they become. Only the gate fills
// them in, from the routine the owner saved and the date of the run, so neither core nor anything
// core has read has a say in them.

type EmailStep = Extract<GateRoutineStep, { do: "email" }>
type TodoStep = Extract<GateRoutineStep, { do: "todo" }>

const SEND_FROM: readonly string[] = [GMAIL_CONNECTOR, PROTON_CONNECTOR]

const asOneText = (text: string): string => text.replaceAll("\r\n", "\n").trim()

/** The email a step sends on a run, from an account that can send. */
export function emailOf(step: EmailStep, facts: BlankFacts, from: MailSender) {
  const plain = (address: string) => plainAddress(address) ?? address
  return {
    kind: "email.send" as const,
    connector: from.connector,
    from: from.address,
    args: {
      to: step.to.map(plain),
      ...(step.cc === undefined || step.cc.length === 0
        ? {}
        : { cc: step.cc.map(plain) }),
      subject: asOneText(fillBlanks(step.subject, facts)),
      body: asOneText(fillBlanks(step.body, facts)),
    },
  }
}

/** The to-do a step adds on a run. */
export function todoOf(step: TodoStep, facts: BlankFacts) {
  return {
    kind: "things.add_todo" as const,
    args: {
      title: asOneText(fillBlanks(step.title, facts)),
      ...(step.notes === undefined
        ? {}
        : { notes: asOneText(fillBlanks(step.notes, facts)) }),
      ...(step.dueInDays === undefined
        ? {}
        : { deadline: addDays(facts.date, step.dueInDays) }),
    },
  }
}

/** The date whose words are longest, so a text that fits on it fits on every date. */
const LONGEST: BlankFacts = { date: "2027-09-30", due: "2027-09-30" }
const sampleSender = (connector: string): MailSender => ({
  connector,
  address: "owner@example.invalid",
})

const TOO_LONG = "gets too long once its dates are filled in"

function lineProblem(text: string): string | undefined {
  return /[\r\n]/.test(text.trim())
    ? "must be one line of text"
    : unseenProblem(text)
}

const textProblem = (text: string) => unseenProblem(asOneText(text))

const named = (name: string, problem: string | undefined) =>
  problem === undefined ? undefined : `${name} ${problem}`

function emailProblem(step: EmailStep): string | undefined {
  if (!SEND_FROM.includes(step.account))
    return `eido cannot send email from ${step.account}`
  const all = [...step.to, ...(step.cc ?? [])]
  const wrong = all.find((address) => plainAddress(address) === undefined)
  if (wrong !== undefined)
    return `each recipient must be one bare address such as name@example.com${unseenProblem(wrong) === undefined ? `, not ${wrong}` : ""}`
  if (new Set(all.map((address) => address.toLowerCase())).size !== all.length)
    return "an address is there twice"
  return (
    named("the subject", lineProblem(step.subject)) ??
    named("the email", textProblem(step.body)) ??
    (validateIntent(emailOf(step, LONGEST, sampleSender(step.account))).ok
      ? undefined
      : `the email ${TOO_LONG}`)
  )
}

function stepProblem(step: GateRoutineStep): string | undefined {
  switch (step.do) {
    case "brief":
      return undefined
    case "ask":
      return named("the question", textProblem(step.question))
    case "write":
      return named("the request", textProblem(step.request))
    case "email":
      return emailProblem(step)
    case "todo":
      return (
        named("the title", lineProblem(step.title)) ??
        named("the note", textProblem(step.notes ?? "")) ??
        (validateIntent(todoOf(step, LONGEST)).ok
          ? undefined
          : `the to-do ${TOO_LONG}`)
      )
  }
}

/**
 * Why a routine's words cannot be saved, or undefined: something the owner would not see in them,
 * an address eido cannot send to, or a text no run could send. The blanks are checked before this.
 */
export function wordsProblem(routine: GateRoutine): string | undefined {
  const { when, ends } = routine
  const people = [
    ...(when.type === "mail" && when.people !== undefined ? [when.people] : []),
    ...(ends?.type === "mail" ? [ends.people] : []),
  ]
  const problem = named("the name", lineProblem(routine.name))
  // A name nobody can read is not repeated.
  if (problem !== undefined) return problem
  const inside =
    people
      .map(({ name }) => named("a person’s name", lineProblem(name)))
      .find((found) => found !== undefined) ??
    routine.steps.map(stepProblem).find((found) => found !== undefined)
  return named(`${routine.name}:`, inside)
}

/**
 * The name of the first routine with an email that Gmail would not send exactly as written, or
 * undefined. No date changes that, so the owner hears it before they save it and not on every run.
 */
export async function unsendable(
  routines: readonly GateRoutine[]
): Promise<string | undefined> {
  for (const { name, steps } of routines)
    for (const step of steps)
      if (
        step.do === "email" &&
        step.account === GMAIL_CONNECTOR &&
        !(await gmailSendsExactly(
          emailOf(step, LONGEST, sampleSender(GMAIL_CONNECTOR))
        ))
      )
        return name
  return undefined
}
