import type { DatabaseSync } from "node:sqlite"
import type {
  AccessAct,
  AccessHide,
  GateAccessRules,
  GateAssistantLookFacts,
  GateAssistantLookTexts,
} from "@eido/schemas"
import {
  ACCESS_AREAS,
  searchWords,
  viewHolds,
  viewItem,
  wordsHeld,
} from "@eido/schemas"
import { REMOTE_ASSISTANT } from "../decisions/places"
import { accessState } from "../access/layers"
import { signedAccess } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import type { AssistantContext } from "./types"
import type { AssistantWork, WorkJob } from "./work"

// The rules most assistant tests start from: every area open word for word with private subjects
// left out, and the same act everywhere. A test about the rules themselves signs its own.

export function openRules(
  db: DatabaseSync,
  act: AccessAct,
  {
    see = 100,
    hide = ["sensitive"],
  }: { see?: number; hide?: AccessHide[] } = {}
): void {
  signedAccess(db, {
    lines: ACCESS_AREAS.map((area) => ({
      party: REMOTE_ASSISTANT,
      thing: `area:${area}`,
      see,
      hide,
      act,
    })),
  })
}

/** Rules for email: what holds for every one, and a line for some addresses or domains. */
export function mailRules(
  every: AccessAct,
  { allow = [], ask = [] }: { allow?: string[]; ask?: string[] } = {}
): GateAccessRules {
  const listed = [
    ...allow.map((match) => ({ match, act: 2 as const })),
    ...ask.map((match) => ({ match, act: 1 as const })),
  ].map((entry, index) => ({ ...entry, id: `listed-${String(index)}` }))
  return {
    edition: 1,
    dial: 0,
    groups: listed.map(({ id, match }) => ({
      id,
      name: match,
      kind: match.includes("@") ? "person" : "company",
      about: "",
      match: [match],
      areas: ["email"],
    })),
    lines: [
      { party: REMOTE_ASSISTANT, thing: "area:email", act: every },
      ...listed.map(({ id, act }) => ({
        party: REMOTE_ASSISTANT,
        thing: `group:${id}`,
        act,
      })),
    ],
  }
}

/** What a call from the remote assistant gets on this gate, which has nothing to read. */
export function contextOf(
  s: Pick<Setup, "db" | "policy">,
  extra: Partial<AssistantContext> = {}
): AssistantContext {
  return {
    db: s.db,
    policy: s.policy,
    party: REMOTE_ASSISTANT,
    access: () => accessState(s.db),
    dataPlane: () => ({ status: 404, body: {} }),
    now: () => Date.now(),
    ...extra,
  }
}

let calls = 0
/**
 * The arguments of a call as a client sends them: a proposing tool also gets a key of its own. A
 * group carries one for each of its calls instead, which the test gives.
 */
export function keyed(
  tool: string,
  args: Record<string, unknown> = {}
): Record<string, unknown> {
  if (!tool.startsWith("propose_") || tool === "propose_group") return args
  calls += 1
  return { request_key: `test-call-${String(calls)}`, ...args }
}

/** A work channel whose core answers each job with `reply`. */
export function workOf(reply: AssistantWork["ask"]): AssistantWork {
  return { ask: reply, route: () => undefined, stop: () => undefined }
}

/** An item as core holds it: what it reports of it, and every part of its text. */
export type CoreItem = {
  fact: GateAssistantLookFacts["items"][number]
  text: Omit<GateAssistantLookTexts["items"][number], "id">
}

/**
 * Core's answers to `look`, over items listed newest first. It pages them, finds a search's words in
 * all of an item and then in the reader's view of it, and gives every part it has of what it is
 * asked for, more than was asked.
 */
export function lookAnswer(
  items: readonly CoreItem[],
  job: WorkJob,
  terms: Readonly<Record<string, readonly string[]>> = {}
): unknown {
  if (job.kind === "look") {
    const words = searchWords(job.about)
    const found = items.filter(
      ({ text }) =>
        words.length === 0 ||
        wordsHeld(words, {
          names: [text.who ?? "", ...(text.names ?? [])].join("\n"),
          text: `${text.about ?? ""}\n${text.text ?? ""}`,
        }) > 0
    )
    const from = job.skip ?? 0
    return {
      items: found.slice(from, from + job.limit).map(({ fact }) => fact),
      more: found.length > from + job.limit,
    }
  }
  if (job.kind === "look_find")
    return {
      items: job.items.flatMap(({ id, ...level }) => {
        const item = items.find(({ fact }) => fact.id === id)
        const view =
          item === undefined
            ? undefined
            : viewItem({ id, ...item.text }, level, terms)
        const words =
          view === undefined || view === "count"
            ? 0
            : viewHolds(view, searchWords(job.about))
        return words > 0 ? [{ id, words }] : []
      }),
    }
  if (job.kind !== "look_texts") throw new Error(job.kind)
  return {
    items: items
      .filter(({ fact }) => job.items.some(({ id }) => id === fact.id))
      .map(({ fact, text }) => ({ id: fact.id, ...text })),
  }
}
