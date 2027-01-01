import {
  validateGateAssistantWorkPoll,
  validateGateMessagesPeople,
  validateGateMessagesSyncPage,
} from "@eido/schemas"
import type {
  GateAssistantWorkPoll,
  SensitiveWords,
  ValidationResult,
} from "@eido/schemas"
import {
  namePeople,
  syncTexts,
} from "../connectors/messages/messages.test-support"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { owe } from "../prepared/prepared.test-support"
import type { OwedSpec } from "../prepared/prepared.test-support"
import { fakeModel, nothingUnasked } from "./access.test-support"
import { createLook } from "./look"
import { opensArea } from "./rules"
import type { AccessLayers } from "./rules"
import { createUnitReader } from "./units"

// Core's half of a look, run as a process of its own so that a test of the gate can ask the real
// one and not a stand-in (`packages/gate/src/internal/assistant/look-core.test.ts`). The two sides
// share no import, here as in the running eido (ADR 0003). Each message in is either what the
// owner's Messages hold or the mail threads somebody waits on, which starts an empty index with
// it, or one poll with a job.

const now = Date.parse("2030-01-10T12:00:00.000Z")

function checked<T>(result: ValidationResult<T>): T {
  if (!result.ok) throw new Error(result.errors.join("; "))
  return result.value
}

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null
    ? Object.entries(value).find(([key]) => key === name)?.[1]
    : undefined

async function lookOver(message: unknown): Promise<{
  answer: (poll: GateAssistantWorkPoll) => Promise<unknown>
}> {
  const { db, property } = await ledgerFixture()
  const threads = field(message, "threads")
  if (Array.isArray(threads))
    // The test that sends them is typed by what it sends them for.
    for (const spec of threads as Omit<OwedSpec, "entityId">[])
      await owe(db, { ...spec, entityId: property.id })
  else {
    const page = checked(validateGateMessagesSyncPage(field(message, "page")))
    const { people } = checked(
      validateGateMessagesPeople(field(message, "people"))
    )
    await syncTexts(db, property.id, page.messages, page.conversations)
    namePeople(db, people)
  }
  let layers: AccessLayers = []
  let words: SensitiveWords = { terms: {}, flags: [] }
  const look = createLook({
    db,
    reader: createUnitReader(db, () => new Set(), nothingUnasked),
    model: () => Promise.resolve(fakeModel()),
    opensArea: (area) => opensArea(layers, area),
    textsCurrent: () => true,
    wanted: () => undefined,
    words: () => words,
    listed: () => ({ shown: [] }),
    now: () => now,
    stepMs: 1,
  })
  return {
    answer({ jobs, access }) {
      layers = access?.layers ?? []
      words = {
        terms: Object.fromEntries(
          access?.terms.map(({ subject, words }) => [subject, words]) ?? []
        ),
        flags: access?.patterns ?? [],
      }
      const job = jobs[0]?.job
      const signal = AbortSignal.timeout(30_000)
      switch (job?.kind) {
        case "look":
          return look.look(job, signal)
        case "look_texts":
          return look.texts(job, signal)
        case "text_target":
          return look.target(job, signal)
        default:
          throw new Error(`no answer to ${job?.kind ?? "nothing"}`)
      }
    },
  }
}

let core: Awaited<ReturnType<typeof lookOver>> | undefined
let turn = Promise.resolve()
process.on("message", (message: unknown) => {
  turn = turn.then(async () => {
    const poll = field(message, "poll")
    if (poll === undefined) core = await lookOver(message)
    process.send?.(
      poll === undefined
        ? {}
        : ((await core?.answer(checked(validateGateAssistantWorkPoll(poll)))) ??
            {})
    )
  })
})
