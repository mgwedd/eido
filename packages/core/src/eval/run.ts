import { createHash } from "node:crypto"
import { validateIntentResult } from "@eido/schemas"
import { validateIntent } from "@eido/schemas"
import type { Intent } from "@eido/schemas"
import { THINGS_CONNECTOR, THINGS_MIME } from "../connectors/things/sync"
import { openDataDb } from "../ledger/db"
import { ingestBatch } from "../index/ingest"
import { createInferenceQueue } from "../inference/queue"
import type { ModelClient } from "../inference/types"
import { proposeIntents } from "../propose/propose"
import type { ProposeDeps } from "../propose/propose"
import { createProposalLimiter } from "../propose/limiter"
import { caseDiff, scores } from "./score"
import type {
  EvalCase,
  EvalOptions,
  EvalReminderList,
  EvalReport,
  EvalVerdict,
} from "./types"

const EMPTY_RESULT = {
  estimatedPromptTokens: 1,
  reportedPromptTokens: 1,
  truncationSuspected: false,
  finishReason: "stop" as const,
}

function seedCase(testCase: EvalCase): {
  db: ReturnType<typeof openDataDb>
  seed: string
} {
  const db = openDataDb(":memory:")
  db.prepare(
    "INSERT INTO entities (id, kind, name, tag, created_at) VALUES (?, 'personal', ?, 'EVAL', ?)"
  ).run("eval-entity", "Synthetic evaluation", "2025-01-01T00:00:00.000Z")
  db.prepare("INSERT INTO default_entity (id, entity_id) VALUES (1, ?)").run(
    "eval-entity"
  )
  const documents = testCase.messages.map((message) => {
    const sha256 = createHash("sha256")
      .update(`${testCase.id}\n${message.id}\n${message.date}\n${message.body}`)
      .digest("hex")
    return {
      sha256,
      source: "eval-fixture",
      sourceRef: message.id,
      mime: "message/rfc822",
      entityId: "eval-entity",
      title: message.subject,
      body: message.body,
      occurredAt: message.date,
      // One thread per case, so the context pack holds every message of a multi-message case.
      headers: { messageId: message.id, threadId: testCase.id },
      addresses: [
        { role: "from" as const, address: message.from },
        ...message.to.map((address) => ({ role: "to" as const, address })),
      ],
    }
  })
  ingestBatch(db, {
    connector: "eval-fixture",
    stream: testCase.id,
    documents,
    nextCursor: "done",
  })
  seedTodos(db, testCase)
  seedEvents(db, testCase)
  return { db, seed: documents[0]?.sha256 ?? "" }
}

/** Index the case's to-dos the way the Things sync does, so the real pack builder lists them. */
function seedTodos(
  db: ReturnType<typeof openDataDb>,
  testCase: EvalCase
): void {
  const todos = testCase.todos ?? []
  if (todos.length === 0) return
  const documents = todos.map((todo) => ({
    sha256: createHash("sha256")
      .update(`${testCase.id}\n${todo.id}\n${todo.title}\n${todo.status}`)
      .digest("hex"),
    source: THINGS_CONNECTOR,
    sourceRef: `things:///show?id=${encodeURIComponent(todo.id)}`,
    mime: THINGS_MIME,
    entityId: "eval-entity",
    title: todo.title,
    body: todo.title,
    occurredAt: "2025-01-01T00:00:00.000Z",
  }))
  ingestBatch(db, {
    connector: THINGS_CONNECTOR,
    stream: `${testCase.id}-todos`,
    documents,
    heads: documents.map((d) => ({
      source: d.source,
      sourceRef: d.sourceRef,
      sha256: d.sha256,
    })),
    nextCursor: "done",
  })
  const insert = db.prepare(
    "INSERT INTO things_todo_facts (sha256, todo_id, status, due_date) VALUES (?, ?, ?, ?)"
  )
  for (const [i, todo] of todos.entries())
    insert.run(
      documents[i]?.sha256 ?? "",
      todo.id,
      todo.status,
      todo.due ?? null
    )
}

/** Index the case's calendar events the way a calendar sync does, so the real pack builder lists them. */
function seedEvents(
  db: ReturnType<typeof openDataDb>,
  testCase: EvalCase
): void {
  for (const event of testCase.events ?? []) {
    const sha256 = createHash("sha256")
      .update(`${testCase.id}\n${event.source}\n${event.uid}\n${event.title}`)
      .digest("hex")
    const sourceRef = `${event.source}://calendar/eval/event/${encodeURIComponent(event.uid)}`
    ingestBatch(db, {
      connector: event.source,
      stream: `${testCase.id}-events`,
      documents: [
        {
          sha256,
          source: event.source,
          sourceRef,
          mime: "application/x-eido-calendar-event",
          entityId: "eval-entity",
          title: event.title,
          body: event.title,
          occurredAt: event.start,
        },
      ],
      heads: [{ source: event.source, sourceRef, sha256 }],
      nextCursor: "done",
    })
    db.prepare(
      `INSERT INTO calendar_event_facts
         (sha256, source, calendar_id, event_id, start_at, end_at, all_day)
       VALUES (?, ?, 'eval', ?, ?, ?, ?)`
    ).run(
      sha256,
      event.source,
      event.uid,
      event.start,
      event.end,
      event.allDay === true ? 1 : 0
    )
  }
}

/** A Helper that lists the case's reminder lists, all writable, and no calendars or reminders. */
function appleListsFor(
  lists: readonly EvalReminderList[]
): NonNullable<ProposeDeps["apple"]>["client"] {
  return {
    listCalendars: () => Promise.resolve({ calendars: [] }),
    listReminderLists: () =>
      Promise.resolve({
        calendars: lists.map((l) => ({ ...l, writable: true })),
      }),
    listReminders: () => Promise.resolve({ reminders: [] }),
  }
}

export async function runEval(options: EvalOptions): Promise<EvalReport> {
  const diffs = []
  for (const testCase of options.cases) {
    const { db, seed } = seedCase(testCase)
    const inner = options.modelForCase(testCase)
    let firstAttemptSchemaValid = false
    let first = true
    const client: ModelClient = {
      async complete(request, completeOptions) {
        const result = await inner.complete(
          { ...request, temperature: 0, seed: options.seed },
          completeOptions
        )
        if (first) {
          first = false
          try {
            firstAttemptSchemaValid = validateIntentResult(
              JSON.parse(result.text)
            ).ok
          } catch {
            firstAttemptSchemaValid = false
          }
        }
        return result
      },
    }
    const proposals: Intent[] = []
    const proposalResult = await proposeIntents(
      { id: testCase.id, text: testCase.request, seed },
      {
        timezone: "Etc/UTC",
        db,
        queue: createInferenceQueue(client),
        gate: {
          propose(input) {
            const checked = validateIntent(input.intent)
            if (!checked.ok)
              throw new Error("proposal path submitted an invalid intent")
            proposals.push(checked.value)
            options.onProposal?.(checked.value)
            return Promise.resolve({
              id: `eval-${String(proposals.length)}`,
              tier: "approval",
              state: "pending",
            })
          },
        },
        ...(testCase.reminderLists === undefined
          ? {}
          : { apple: { client: appleListsFor(testCase.reminderLists) } }),
        limiter: createProposalLimiter({
          maxProposalsPerHour: 1,
          now: () => 0,
        }),
        config: {
          budgetTokens: 4000,
          maxIntentsPerRequest: 10,
          charsPerToken: 3,
        },
        now: () => new Date("2025-01-01T00:00:00.000Z"),
      }
    )
    if (proposalResult.status === "rate_limited")
      throw new Error("eval proposal limiter unexpectedly rejected a case")
    const verdict = options.verdicts[testCase.id] ?? "reject"
    diffs.push(caseDiff(testCase, proposals, verdict, firstAttemptSchemaValid))
    db.close()
  }
  return {
    seed: options.seed,
    temperature: 0,
    modelId: options.modelId,
    scores: scores(diffs),
    cases: diffs,
  }
}

export type { EvalVerdict }
export const emptyInferenceResult = (text: string) => ({
  ...EMPTY_RESULT,
  text,
})
