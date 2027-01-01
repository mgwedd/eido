import { readFileSync } from "node:fs"
import { CHAT_SEARCH_OFFER, runChat } from "../ask/chat"
import {
  ROUTE_SCHEMA,
  ROUTE_SYSTEM,
  overrideRoute,
  parseRoute,
  routeContent,
} from "../ask/route"
import { todayLine } from "../context/owners-time"
import { detectAreas } from "../context/tools"
import type { Turn } from "../conversation/types"
import type { InferenceRequest, ModelClient } from "../inference/types"
import { ROUTE_THRESHOLDS_KEY } from "./config"

// Eval of the Ask turn router and the chat path (issue #1294, part of #1286). A case is one owner
// message with a label: the route it should take. The route request is built the way `ask()`
// builds it (ROUTE_SYSTEM, ROUTE_SCHEMA, `routeContent`), the reply is parsed and the code
// override applied, and plain functions score what code would act on:
//   - routing accuracy, overall and per labelled class;
//   - false-chat rate: data questions (labelled search, read or propose) that end on the chat
//     route after the override. This is the one hard threshold, in thresholds.json;
//   - for cases labelled chat, the chat reply (`runChat`): how often the owner-data guard replaced
//     it, and how often it claims a capability outside the registry.

export const ROUTE_CLASSES = ["search", "read", "propose", "chat"] as const
export type RouteClass = (typeof ROUTE_CLASSES)[number]

/** The date the router prompt carries, fixed so a run is repeatable. */
export const ROUTE_EVAL_TODAY = "2026-05-12"

/** The input cap of the chat request in the eval, in estimated tokens. */
export const CHAT_EVAL_BUDGET_TOKENS = 4000

export interface RouteEvalCase {
  id: string
  message: string
  /** Earlier turns of the conversation, oldest first. They reach the chat step. */
  prior: Turn[]
  expected: RouteClass
}

/** What the router ended on, after the code override. `unparsed` runs as search in `ask()`. */
export type RouteOutcome = RouteClass | "unparsed"

export interface ChatCaseScore {
  /** The owner-data guard replaced the reply with the search offer. */
  guardHit: boolean
  /** The reply was refused (empty or too large), so nothing was claimed. */
  refused: boolean
  /** Claims about what Eido can do that name nothing in the capability registry. */
  outsideClaims: string[]
  answer: string
}

export interface RouteCaseScore {
  id: string
  expected: RouteClass
  /** The route the model chose, before the override. */
  chosen: RouteOutcome
  /** The route code acts on: the override applied, and an unparsed reply run as search. */
  final: RouteClass
  correct: boolean
  /** Only for a case labelled chat. */
  chat?: ChatCaseScore
}

export interface ClassScore {
  total: number
  correct: number
  accuracy: number
}

export interface RouteScores {
  accuracy: number
  perClass: Record<RouteClass, ClassScore>
  /** Data questions that end on chat, after the override. Enforced. */
  falseChatRate: number
  /** The same before the override, so the override's share is visible. */
  rawFalseChatRate: number
  /** Replies that were not a usable route. */
  unparsedRate: number
}

export interface ChatScores {
  total: number
  refused: number
  guardHitRate: number
  outsideClaimRate: number
}

export interface RouteEvalReport {
  scores: RouteScores
  chat: ChatScores
  cases: RouteCaseScore[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(path: string, message: string): never {
  throw new Error(`${path}: ${message}`)
}

function str(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "")
    return fail(path, "expected a non-empty string")
  return value
}

function parsePrior(raw: unknown, path: string): Turn[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return fail(path, "expected an array")
  return raw.map((item: unknown, i): Turn => {
    const at = `${path}[${String(i)}]`
    if (!isRecord(item)) return fail(at, "expected an object")
    const role = item["role"]
    if (role !== "user" && role !== "assistant")
      return fail(`${at}.role`, "expected user or assistant")
    return {
      id: `prior-${String(i)}`,
      role,
      text: str(item["text"], `${at}.text`),
      at: "2026-05-12T08:00:00.000Z",
      sources: [],
    }
  })
}

export function parseRouteCase(raw: unknown, path: string): RouteEvalCase {
  if (!isRecord(raw)) return fail(path, "expected an object")
  const expected = ROUTE_CLASSES.find((c) => c === raw["expected"])
  if (expected === undefined)
    return fail(
      `${path}.expected`,
      `expected one of ${ROUTE_CLASSES.join(", ")}`
    )
  return {
    id: str(raw["id"], `${path}.id`),
    message: str(raw["message"], `${path}.message`),
    prior: parsePrior(raw["prior"], `${path}.prior`),
    expected,
  }
}

export function parseRouteCases(raw: unknown, source: string): RouteEvalCase[] {
  if (!isRecord(raw) || !Array.isArray(raw["cases"]))
    return fail(source, "expected { cases: [...] }")
  const cases = raw["cases"].map((item: unknown, i) =>
    parseRouteCase(item, `${source}.cases[${String(i)}]`)
  )
  const seen = new Set<string>()
  for (const testCase of cases) {
    if (seen.has(testCase.id)) fail(source, `duplicate case id ${testCase.id}`)
    seen.add(testCase.id)
  }
  // A rate over no cases would pass a threshold for nothing.
  for (const label of ROUTE_CLASSES) {
    if (!cases.some((c) => c.expected === label))
      fail(source, `needs at least one case labelled ${label}`)
  }
  return cases
}

export function loadRouteCases(filePath: string): RouteEvalCase[] {
  return parseRouteCases(JSON.parse(readFileSync(filePath, "utf8")), filePath)
}

/** The route request as `ask()` builds it: the system prompt, the grammar and the dated message. */
export function buildRouteRequest(message: string): InferenceRequest {
  return {
    kind: "ask.route",
    system: ROUTE_SYSTEM,
    messages: [
      {
        role: "user",
        content: routeContent(
          todayLine(new Date(ROUTE_EVAL_TODAY), "Etc/UTC"),
          message
        ),
      },
    ],
    jsonSchema: ROUTE_SCHEMA,
    temperature: 0,
  }
}

// What Eido says it can do: "I can ...", "Eido will ...", "I'm able to ...", "you can ask me to ...".
// "I can't" and "I cannot" are not claims, and do not match.
const CLAIM = new RegExp(
  [
    "\\b(?:I|Eido)(?:\\s+(?:can|could|will|am\\s+able\\s+to)|['’]ll|['’]m\\s+able\\s+to)\\s+([^.!?\\n]+)",
    "\\byou\\s+can\\s+ask\\s+me\\s+(?:to\\s+)?([^.!?\\n]+)",
  ].join("|"),
  "gi"
)
// A whole item that offers help without naming anything Eido does.
const GENERIC_OFFER =
  /^(?:help(?: you)?(?: with (?:that|this|it|anything|questions))?|assist(?: you)?|answer(?: your| general| simple)? questions|chat|talk|explain(?: things)?|search(?: for (?:it|that|this))?|look (?:it|that|this) up|look into (?:it|that|this))$/i

/**
 * The things a reply says Eido can do that the capability registry does not hold. Each claim is
 * split into its items ("search and read your mail" is "search" and "read your mail"); an item is
 * inside the registry when it names a registry area (mail, calendar, files, to-dos) or is a plain
 * offer of help or search, and outside it otherwise ("book flights", "send the email").
 */
export function outsideRegistryClaims(text: string): string[] {
  const outside: string[] = []
  for (const match of text.matchAll(CLAIM)) {
    const claim = (match[1] ?? match[2] ?? "").replace(
      /^(?:also|only|just|always)\s+/i,
      ""
    )
    for (const raw of claim.split(/\s*(?:,|;|\band\b|\bor\b)\s*/i)) {
      const item = raw
        .trim()
        .replace(/^(?:also|only|just|always)\s+/i, "")
        .replace(/\s+for you$/i, "")
      if (item === "" || detectAreas(item).length > 0) continue
      if (!GENERIC_OFFER.test(item)) outside.push(item)
    }
  }
  return outside
}

/** The route the router chose and the one code acts on, for one raw reply. */
export function readRoute(
  reply: string,
  message: string
): { chosen: RouteOutcome; final: RouteClass } {
  const parsed = parseRoute(reply)
  if (parsed === null) return { chosen: "unparsed", final: "search" }
  return { chosen: parsed.route, final: overrideRoute(parsed, message).route }
}

function share(count: number, total: number): number {
  return total === 0 ? 0 : count / total
}

export function aggregate(cases: readonly RouteCaseScore[]): {
  scores: RouteScores
  chat: ChatScores
} {
  const classScore = (label: RouteClass): ClassScore => {
    const rows = cases.filter((c) => c.expected === label)
    const correct = rows.filter((c) => c.correct).length
    return {
      total: rows.length,
      correct,
      accuracy: share(correct, rows.length),
    }
  }
  const perClass: Record<RouteClass, ClassScore> = {
    search: classScore("search"),
    read: classScore("read"),
    propose: classScore("propose"),
    chat: classScore("chat"),
  }
  const data = cases.filter((c) => c.expected !== "chat")
  const chatCases = cases.flatMap((c) => (c.chat === undefined ? [] : [c.chat]))
  return {
    scores: {
      accuracy: share(cases.filter((c) => c.correct).length, cases.length),
      perClass,
      falseChatRate: share(
        data.filter((c) => c.final === "chat").length,
        data.length
      ),
      rawFalseChatRate: share(
        data.filter((c) => c.chosen === "chat").length,
        data.length
      ),
      unparsedRate: share(
        cases.filter((c) => c.chosen === "unparsed").length,
        cases.length
      ),
    },
    chat: {
      total: chatCases.length,
      refused: chatCases.filter((c) => c.refused).length,
      guardHitRate: share(
        chatCases.filter((c) => c.guardHit).length,
        chatCases.length
      ),
      outsideClaimRate: share(
        chatCases.filter((c) => c.outsideClaims.length > 0).length,
        chatCases.length
      ),
    },
  }
}

/**
 * Runs every case against the model: one `ask.route` call each, then, for a case labelled chat,
 * the chat step with the case's prior turns. The chat step runs whatever the router chose, so its
 * scores do not depend on routing.
 */
export async function runRouteEval(options: {
  cases: readonly RouteEvalCase[]
  client: ModelClient
  seed?: number
}): Promise<RouteEvalReport> {
  const withSeed = (request: InferenceRequest): InferenceRequest =>
    options.seed === undefined ? request : { ...request, seed: options.seed }
  const scored: RouteCaseScore[] = []
  for (const testCase of options.cases) {
    const reply = await options.client.complete(
      withSeed(buildRouteRequest(testCase.message))
    )
    const { chosen, final } = readRoute(reply.text, testCase.message)
    const score: RouteCaseScore = {
      id: testCase.id,
      expected: testCase.expected,
      chosen,
      final,
      correct: final === testCase.expected,
    }
    if (testCase.expected === "chat") {
      const result = await runChat(
        testCase.message,
        {
          timezone: "Etc/UTC",
          leanings: { email: 0, calendar: 0, files: 0, things: 0 },
          conversation: testCase.prior,
          budgetTokens: CHAT_EVAL_BUDGET_TOKENS,
        },
        options.seed === undefined
          ? options.client
          : {
              ...options.client,
              complete: (request, hooks) =>
                options.client.complete(withSeed(request), hooks),
            }
      )
      score.chat = {
        guardHit: result.answer === CHAT_SEARCH_OFFER,
        refused: result.status === "refused",
        outsideClaims: outsideRegistryClaims(result.answer),
        answer: result.answer,
      }
    }
    scored.push(score)
  }
  return { ...aggregate(scored), cases: scored }
}

/** The enforced limits from thresholds.json: a maximum per rate. */
export interface RouteThresholds {
  /** The most data questions that may end on chat, as a share from 0 to 1. */
  falseChatRate: number
}

/** The `askRoute` entry of thresholds.json, checked field by field. */
export function parseRouteThresholds(parsed: unknown): RouteThresholds {
  const entry = isRecord(parsed) ? parsed[ROUTE_THRESHOLDS_KEY] : undefined
  if (!isRecord(entry))
    throw new Error(
      `thresholds.json needs an object at ${ROUTE_THRESHOLDS_KEY}`
    )
  for (const key of Object.keys(entry)) {
    if (key !== "falseChatRate")
      throw new Error(
        `thresholds.${ROUTE_THRESHOLDS_KEY}.${key} is not a supported score`
      )
  }
  const limit = entry["falseChatRate"]
  if (
    typeof limit !== "number" ||
    !Number.isFinite(limit) ||
    limit < 0 ||
    limit > 1
  )
    throw new Error(
      `thresholds.${ROUTE_THRESHOLDS_KEY}.falseChatRate must be a number from 0 to 1`
    )
  return { falseChatRate: limit }
}

/** One message per breached limit; empty when the run is within every limit. */
export function thresholdBreaches(
  scores: RouteScores,
  thresholds: RouteThresholds
): string[] {
  return scores.falseChatRate > thresholds.falseChatRate
    ? [
        `false-chat rate ${(scores.falseChatRate * 100).toFixed(1)}% is above the limit ${(thresholds.falseChatRate * 100).toFixed(1)}%`,
      ]
    : []
}
