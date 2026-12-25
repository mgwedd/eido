import { randomBytes } from "node:crypto"
import {
  MOST_DAYS_BEFORE,
  isCalendarDate,
  isPersonalDomain,
  localParts,
  mailEntryProblem,
  matchEntry,
  nextRun,
  routineProblem,
  validateGateRoutine,
} from "@eido/schemas"
import type {
  CoreApiRoutineDraft,
  GateRoutine,
  GateRoutinePeople,
} from "@eido/schemas"
import { tokenize } from "../index/text"
import type { EmailConnectorChoice } from "../propose/email-connectors"
import type { RoutineModel } from "./types"

// The owner's sentence as a routine (ADR 0026). The model on the Mac only fills in a form, and what
// it wrote is checked by code: an address has to be in the sentence, or belong to someone the owner
// writes to who is named there, and a date has to be said there. What is not is left for the card
// to ask. Nothing is saved: a routine begins when the owner turns it on there.

type Need = NonNullable<CoreApiRoutineDraft["needs"]>[number]

const TIME = { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }
const DATE = { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" }
const text = (maxLength: number) => ({
  type: "string",
  minLength: 1,
  maxLength,
})
const object = (
  properties: Record<string, unknown>,
  optional: string[] = []
) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties).filter((name) => !optional.includes(name)),
  properties,
})
const STEP = { type: "integer", minimum: 1, maximum: 12 }

/** JSON-schema mode turns this into a grammar, so the model can only fill in this form. */
const DRAFT_SCHEMA = {
  oneOf: [
    object({ routine: { const: false } }),
    object({
      routine: { const: true },
      name: text(80),
      when: {
        oneOf: [
          object(
            {
              type: { const: "time" },
              time: TIME,
              repeat: {
                oneOf: [
                  object({
                    every: { const: "week" },
                    days: {
                      type: "array",
                      minItems: 1,
                      maxItems: 7,
                      items: { type: "integer", minimum: 1, maximum: 7 },
                    },
                    step: STEP,
                  }),
                  object({
                    every: { const: "month" },
                    day: { type: "integer", minimum: 1, maximum: 31 },
                    step: STEP,
                  }),
                ],
              },
              from: DATE,
            },
            ["from"]
          ),
          object(
            {
              type: { const: "mail" },
              who: text(200),
              answers: { type: "boolean" },
            },
            ["who"]
          ),
          object({
            type: { const: "bill" },
            daysBefore: {
              type: "integer",
              minimum: 0,
              maximum: MOST_DAYS_BEFORE,
            },
            time: TIME,
          }),
        ],
      },
      steps: {
        type: "array",
        minItems: 1,
        maxItems: 5,
        items: {
          oneOf: [
            object({
              do: { const: "email" },
              to: {
                type: "array",
                minItems: 1,
                maxItems: 5,
                items: text(200),
              },
              subject: text(200),
              body: text(4000),
            }),
            object(
              {
                do: { const: "todo" },
                title: text(200),
                dueInDays: { type: "integer", minimum: 0, maximum: 365 },
              },
              ["dueInDays"]
            ),
            object({ do: { const: "ask" }, question: text(500) }),
            object({ do: { const: "write" }, request: text(1000) }),
          ],
        },
      },
      alert: { type: "boolean" },
      ends: {
        oneOf: [
          object({ type: { const: "never" } }),
          object({ type: { const: "date" }, date: DATE }),
          object({
            type: { const: "runs" },
            runs: { type: "integer", minimum: 1, maximum: 1000 },
          }),
          object({ type: { const: "mail" }, who: text(200) }),
        ],
      },
    }),
  ],
} satisfies Record<string, unknown>

/** Stable across requests, so the server's prompt cache keeps it. */
const DRAFT_SYSTEM = [
  "The owner describes something that should happen again and again. You fill in a form with it. You save nothing and change nothing: the owner reads the form and decides.",
  'Reply with JSON only. When the sentence describes nothing that repeats or waits for something, reply {"routine":false}.',
  "name: a few words for it.",
  'when: "time" for a time that repeats (days: 1 is Monday and 7 is Sunday; every day is all seven; step 2 is every other week or month; day 31 is the last day of the month; from only when the owner says from when), "mail" for mail that arrives (who: the person or company as the owner names them; answers: true when it answers a mail of the owner), "bill" for a bill that comes due.',
  "steps, in order: email (the owner's own words, sent as they stand; to: each person as the owner names them), todo (adds a to-do), ask (looks something up and sums it up), write (writes a change that is different every time, such as a draft of an answer).",
  "alert: false only when the owner wants no alert.",
  "ends: never, unless the owner says when it stops.",
  "Name people and give dates only as the owner's sentence does. Never make up an address, a name or a date.",
  "In the subject, body, title, question and request these blanks stand for dates, filled in each time: {date}, {date+5} (five days later), {month}, {next month}, {next 15} (the next 15th), and for a bill {due}. Use no other blanks and no placeholders.",
].join("\n")

export interface DraftDeps {
  model: () => Promise<RoutineModel>
  /** The addresses of the people the owner writes to that go by a name. */
  addressesOf: (name: string) => string[]
  /** The accounts an email can be sent from. */
  accounts: () => Promise<readonly EmailConnectorChoice[]>
  ownerName: string
  timezone: string
  now: () => Date
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/** Stands for someone the model named though the sentence does not. */
const SOMEONE = "someone"

/** The model's form in the shape of a routine, with names where addresses belong. */
function asRoutine(form: Record<string, unknown>, account: string): unknown {
  const people = (who: unknown): unknown =>
    typeof who === "string" && who.trim() !== ""
      ? { name: who.trim().slice(0, 80), match: [who.trim().padEnd(3)] }
      : undefined
  const { name, when, steps, alert, ends } = form
  const slug = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 30)
  const whose = isRecord(when) ? people(when["who"]) : undefined
  return {
    id: `${slug}${slug === "" || slug.endsWith("-") ? "" : "-"}${randomBytes(4).toString("hex")}`,
    name,
    on: true,
    when: !isRecord(when)
      ? when
      : when["type"] === "mail"
        ? {
            type: "mail",
            answers: when["answers"],
            ...(whose === undefined ? {} : { people: whose }),
          }
        : when["type"] === "time"
          ? { ...when, missed: "once" }
          : when,
    steps: Array.isArray(steps)
      ? steps.map((step: unknown) =>
          isRecord(step) && step["do"] === "email" && Array.isArray(step["to"])
            ? {
                ...step,
                account,
                to: step["to"].map((to: unknown) => String(to).padEnd(3)),
              }
            : step
        )
      : steps,
    alert,
    ...(!isRecord(ends) || ends["type"] === "never"
      ? {}
      : {
          ends:
            ends["type"] === "mail"
              ? { type: "mail", people: people(ends["who"]) }
              : ends,
        }),
  }
}

const NUMBER_WORDS = [
  ["one", "first", "once"],
  ["two", "second", "twice"],
  ["three", "third"],
  ["four", "fourth"],
  ["five", "fifth"],
  ["six", "sixth"],
  ["seven", "seventh"],
  ["eight", "eighth"],
  ["nine", "ninth"],
  ["ten", "tenth"],
  ["eleven", "eleventh"],
  ["twelve", "twelfth"],
] as const

const MONTHS =
  "january february march april may june july august september october november december".split(
    " "
  )
/** Words that make a date out of today's. */
const RELATIVE =
  /\b(today|tonight|tomorrow|next|this|coming|end of|in (a|an|\d+|\p{L}+) (days?|weeks?|months?|years?))\b/u
const TIME_WORDS =
  /\b(noon|midday|midnight|morning|afternoon|evening|night|lunch|breakfast)\b/

/** What the owner's sentence says, for holding the model's form against it. */
function said(sentence: string) {
  const plain = sentence.toLowerCase()
  const words = new Set(tokenize(sentence))
  const numbers = new Set([
    ...[...plain.matchAll(/\d+/g)].map(([digits]) => Number(digits)),
    ...NUMBER_WORDS.flatMap((names, place) =>
      names.some((name) => words.has(name)) ? [place + 1] : []
    ),
  ])
  return {
    number: (n: number): boolean => numbers.has(n),
    /** A day of the month, or the last one. */
    day: (day: number): boolean =>
      numbers.has(day) || (day >= 28 && /\b(last|end)\b/.test(plain)),
    time: (time: string): boolean => {
      const hour = Number(time.slice(0, 2))
      return (
        numbers.has(hour) ||
        numbers.has(hour % 12 || 12) ||
        TIME_WORDS.test(plain)
      )
    },
    date: (date: string, today: string): boolean => {
      if (!isCalendarDate(date) || date < today) return false
      if (plain.includes(date) || RELATIVE.test(plain)) return true
      const month = MONTHS[Number(date.slice(5, 7)) - 1] ?? ""
      const day = Number(date.slice(8))
      return (
        [...words].some(
          (word) =>
            word.length >= 3 &&
            (month === word ||
              word === month.slice(0, 3) ||
              (month === "september" && word === "sept"))
        ) &&
        (numbers.has(day) || day === 1 || day >= 28)
      )
    },
    text: (part: string): boolean => plain.includes(part.trim().toLowerCase()),
    name: (name: string): boolean => {
      const parts = tokenize(name)
      return parts.length > 0 && parts.every((part) => words.has(part))
    },
  }
}

type Said = ReturnType<typeof said>

/**
 * The address that a person in the form stands for, or their name when nobody knows it. For someone
 * whose mail a routine listens for it may be a domain too, and has to be one eido can listen for.
 */
function resolved(
  who: string,
  sentence: Said,
  { addressesOf }: Pick<DraftDeps, "addressesOf">,
  listens: boolean
): { known: boolean; text: string } {
  const name = who.trim()
  const usable = (text: string): boolean =>
    !listens || mailEntryProblem(text) === undefined
  const entry = matchEntry(name)
  if (entry !== undefined) {
    const written =
      "address" in entry
        ? entry.address
        : "domain" in entry && listens
          ? entry.domain
          : undefined
    if (written !== undefined && usable(written) && sentence.text(written))
      return { known: true, text: written }
  }
  if (!sentence.name(name)) return { known: false, text: SOMEONE }
  const [address, ...others] = addressesOf(name)
  return address === undefined || others.length > 0 || !usable(address)
    ? { known: false, text: name.padEnd(3) }
    : { known: true, text: address }
}

/** The same routine with someone in every place that is still open, to check the rest of it. */
const NOBODY = "someone@example.invalid"

/** Puts people and dates into the form as far as the sentence gives them, and notes the rest. */
function grounded(
  form: GateRoutine,
  sentence: string,
  deps: DraftDeps,
  accounts: readonly EmailConnectorChoice[]
): { routine: GateRoutine; needs: Need[]; problem: string | undefined } {
  const { timezone, now } = deps
  const today = localParts(now(), timezone).date
  const words = said(sentence)
  const needs: Need[] = []
  const open = (what: Need["what"], step?: number): void => {
    needs.push({ what, ...(step === undefined ? {} : { step }) })
  }
  const people = (
    list: { name: string; match: string[] },
    what: "when" | "ends"
  ) => {
    const { known, text } = resolved(list.name, words, deps, true)
    if (!known) open(what)
    return { name: words.name(list.name) ? list.name : text, match: [text] }
  }

  let { when } = form
  if (when.type === "mail" && when.people !== undefined)
    when = { ...when, people: people(when.people, "when") }
  if (when.type === "bill" && !words.time(when.time))
    when = { ...when, time: "09:00" }
  if (when.type === "time") {
    const { from, repeat, ...rest } = when
    if (repeat.every === "month" && !words.day(repeat.day)) open("when")
    const time = words.time(rest.time) ? rest.time : "09:00"
    const every = { ...rest, time, repeat }
    // Every other week or month counts from the first time it runs.
    const first =
      from !== undefined && words.date(from, today)
        ? from
        : repeat.step === 1
          ? undefined
          : nextRun(
              { ...every, repeat: { ...repeat, step: 1 } },
              timezone,
              now()
            )?.date
    when = { ...every, ...(first === undefined ? {} : { from: first }) }
  }

  const [account] = accounts
  const named = accounts.filter(({ label }) => words.name(label))
  const steps = form.steps.map((step, place): GateRoutine["steps"][number] => {
    if (step.do !== "email") return step
    const to = step.to.map((who) => resolved(who, words, deps, false))
    if (to.some(({ known }) => !known)) open("to", place)
    const from = named.length === 1 ? named[0] : account
    if (from === undefined || (accounts.length > 1 && named.length !== 1))
      open("account", place)
    return {
      ...step,
      account: from?.connector ?? step.account,
      to: [...new Set(to.map(({ text }) => text))],
    }
  })

  let { ends } = form
  if (ends?.type === "mail")
    ends = { ...ends, people: people(ends.people, "ends") }
  // A count that nobody said is no end. A date that nobody said may stand for one that was.
  if (ends?.type === "runs" && !words.number(ends.runs)) ends = undefined
  if (ends?.type === "date" && !words.date(ends.date, today)) {
    open("ends")
    ends = undefined
  }

  const { id, name, on, alert } = form
  const routine: GateRoutine = {
    id,
    name,
    on,
    alert,
    when,
    steps,
    ...(ends === undefined ? {} : { ends }),
  }
  const somebody = (list: readonly string[]): string[] =>
    list.map((text) => {
      const entry = matchEntry(text)
      return entry === undefined ||
        ("domain" in entry && isPersonalDomain(entry.domain))
        ? NOBODY
        : text
    })
  const filled = (list: GateRoutinePeople): GateRoutinePeople => ({
    ...list,
    match: list.match.map((text) =>
      mailEntryProblem(text) === undefined ? text : NOBODY
    ),
  })
  const problem = routineProblem({
    ...routine,
    when:
      when.type === "mail" && when.people !== undefined
        ? { ...when, people: filled(when.people) }
        : when,
    steps: steps.map((step) =>
      step.do === "email" ? { ...step, to: somebody(step.to) } : step
    ),
    ...(ends?.type === "mail"
      ? { ends: { ...ends, people: filled(ends.people) } }
      : {}),
  })
  return { routine, needs, problem }
}

/** The model's form, or false when the sentence is about nothing that repeats. */
function parseForm(
  reply: string,
  account: string
): GateRoutine | false | undefined {
  let form: unknown
  try {
    form = JSON.parse(reply)
  } catch {
    return undefined
  }
  if (!isRecord(form)) return undefined
  if (form["routine"] === false) return false
  const checked = validateGateRoutine(asRoutine(form, account))
  return checked.ok ? checked.value : undefined
}

const WEEKDAYS =
  "Sunday Monday Tuesday Wednesday Thursday Friday Saturday".split(" ")

/**
 * The routine a sentence of the owner comes to, or none. The sentence is all the model reads: no
 * mail, file or earlier turn is in the prompt, so nobody else has a say in the form.
 */
export async function draftRoutine(
  sentence: string,
  deps: DraftDeps,
  signal: AbortSignal
): Promise<CoreApiRoutineDraft> {
  const { now, ownerName, timezone } = deps
  const [{ queue }, accounts] = await Promise.all([
    deps.model(),
    // The gate knows them. While it is down, the card asks for the account.
    deps.accounts().catch((): EmailConnectorChoice[] => []),
  ])
  const today = localParts(now(), timezone).date
  const weekday = WEEKDAYS[new Date(`${today}T00:00:00Z`).getUTCDay()] ?? ""
  let problem: string | undefined
  // Once more with what was wrong. A second form that cannot be used is no routine.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { text: reply } = await queue.run(
      "foreground",
      (client) =>
        client.complete(
          {
            kind: "propose.intents",
            system: DRAFT_SYSTEM,
            messages: [
              {
                role: "user",
                content: [
                  `Today is ${weekday}, ${today}.`,
                  ...(ownerName === ""
                    ? []
                    : [`The owner's name is ${ownerName}.`]),
                  `The owner's sentence: ${sentence}`,
                  ...(problem === undefined
                    ? []
                    : [`Your last form could not be used: ${problem}.`]),
                ].join("\n"),
              },
            ],
            jsonSchema: DRAFT_SCHEMA,
            temperature: 0,
          },
          { signal }
        ),
      { signal }
    )
    const form = parseForm(reply, accounts[0]?.connector ?? "mail")
    if (form === false) return {}
    if (form === undefined) {
      problem = "it does not fit the form"
      continue
    }
    const draft = grounded(form, sentence, deps, accounts)
    if (draft.problem === undefined)
      return {
        routine: draft.routine,
        ...(draft.needs.length === 0 ? {} : { needs: draft.needs }),
      }
    ;({ problem } = draft)
  }
  return {}
}
