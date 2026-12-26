import type { DatabaseSync } from "node:sqlite"
import { ACCESS_AREAS, MODEL_PARTIES } from "@eido/schemas"
import type {
  AccessArea,
  GateAccessLine,
  GateOutsideRequest,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { layer, nothingUnasked } from "../access/access.test-support"
import { createUnitReader } from "../access/units"
import { ask } from "../ask/ask"
import { syncTexts, text } from "../connectors/messages/messages.test-support"
import { assembleContext } from "../context/assemble"
import { mail } from "../context/context.test-support"
import { packParts } from "../context/pack-store"
import { ingestBatch } from "../index/ingest"
import { search } from "../index/search"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { createAskOutside } from "../outside/outside"
import { plainContent } from "./fence"
import type { PromptPart } from "./fence"
import { createInferenceQueue } from "./queue"
import type { InferenceRequest } from "./types"

// ADR 0012 and ADR 0017: a text message stays on the Mac until the owner's rules open texts,
// whatever else they open and however many providers have a key. The message travels the real path:
// synced into the index, found by a question, and offered to the readers outside eido.

const SECRET = "the spare key sits under the third flowerpot"
const SENDER = "+15555550123"
const QUESTION = "Where is the spare key?"
/** The choice of conversations in force, as the gate names it. */
const CHOICE = "a".repeat(64)

let db: DatabaseSync
let entityId: string

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  await syncTexts(db, entityId, [
    text("g-secret", "2030-01-04T18:30:00Z", `Reminder: ${SECRET}`),
  ])
})

afterEach(() => {
  db.close()
})

const textOf = (part: PromptPart): string =>
  typeof part === "string" ? part : ""

/** Every word of these areas for every AI model eido can ask, `when` said. */
const opening = (
  areas: readonly AccessArea[],
  when: GateAccessLine["when"]
): GateAccessLine[] =>
  MODEL_PARTIES.flatMap(({ id }) =>
    areas.map((area) => ({
      party: id,
      thing: `area:${area}`,
      see: 100,
      hide: [],
      ...(when === undefined ? {} : { when }),
    }))
  )

const NOT_TEXTS = ACCESS_AREAS.filter((area) => area !== "texts")

/** Asks where the key is, with `reply` as the Mac's answer; `sent` is all the gate was handed. */
async function askUnder(
  lines: GateAccessLine[],
  reply: string,
  read: () => string = () => CHOICE
) {
  const sent: GateOutsideRequest[] = []
  const local: InferenceRequest[] = []
  const client = {
    complete(req: InferenceRequest) {
      local.push(req)
      return Promise.resolve({
        text:
          req.kind === "ask.plan"
            ? JSON.stringify({ terms: ["key"], wants: "find" })
            : reply,
        estimatedPromptTokens: 1,
        reportedPromptTokens: 1,
        truncationSuspected: false,
        finishReason: "stop" as const,
      })
    },
  }
  let rulesRead = 0
  const queue = createInferenceQueue(client)
  const result = await ask(QUESTION, {
    db,
    queue,
    budgetTokens: 4000,
    timezone: "Etc/UTC",
    outside: createAskOutside({
      db,
      reader: createUnitReader(db, () => new Set(), nothingUnasked),
      textsOf: (choice) => choice === read(),
      gate: {
        rules: () => {
          rulesRead += 1
          return Promise.resolve({
            layers: [layer(lines)],
            terms: [],
            messages: CHOICE,
          })
        },
        capabilities: () =>
          Promise.resolve({
            providers: (["lumo", "anthropic", "openai", "gemini"] as const).map(
              (vendor) => ({ vendor, key: true, model: "model-a" })
            ),
            ended: [],
          }),
        outside: (request) => {
          sent.push(request)
          return Promise.resolve({
            status: "answered",
            text: `Answered outside [${request.items[0]?.tag ?? ""}].`,
            model: "model-a",
            standIns: [],
          })
        },
      },
      model: () =>
        Promise.resolve({ queue, modelId: "test-model", contextTokens: 8192 }),
      log: () => undefined,
    }),
  })
  expect(rulesRead).toBe(1)
  return { result, sent, kinds: local.map(({ kind }) => kind) }
}

describe("message material and an AI outside eido", () => {
  test("a message is fenced as a message, and absent from every trusted part of a prompt", async () => {
    const [hit] = search(db, { text: "flowerpot" })
    if (hit === undefined) throw new Error("the message was not indexed")
    const pack = await assembleContext(
      db,
      {
        seed: hit.sha256,
        task: "ask",
        budgetTokens: 4000,
      },
      { timezone: "Etc/UTC" }
    )
    if ("refused" in pack) throw new Error("the pack was refused")
    const parts = packParts(pack)
    expect(plainContent(parts, "pack")).toContain(
      `<material id="pack" source="message" from="${SENDER}" date="Fri, Jan 4, 2030, 6:30 PM">\nReminder: ${SECRET}\n</material id="pack">`
    )
    expect(parts.map(textOf).join("")).not.toContain("flowerpot")
  })

  test.each([
    ["no area", opening([], undefined)],
    ["every other area", opening(NOT_TEXTS, undefined)],
    ["every other area, ahead of the Mac", opening(NOT_TEXTS, "first")],
    ["every other area, in place of the Mac", opening(NOT_TEXTS, "only")],
  ])(
    "stays on the Mac under rules that open %s, whether the Mac can answer or not",
    async (_name, lines) => {
      const answered = await askUnder(lines, "Under a flowerpot [M1].")
      expect(answered.sent).toEqual([])
      expect(answered.result.answer).toBe("Under a flowerpot [M1].")
      expect(answered.result.readBy).toBeUndefined()

      const failed = await askUnder(lines, "no match found")
      expect(failed.sent).toEqual([])
      expect(failed.result.readBy).toBeUndefined()
      expect(failed.kinds).toEqual(["ask.plan", "ask.answer"])
    }
  )

  test("is left out when a mail found beside it is sent", async () => {
    ingestBatch(db, {
      connector: "gmail",
      stream: "INBOX",
      documents: [
        {
          ...mail({
            id: "lock",
            date: "2030-01-05T09:00:00Z",
            subject: "Front door key",
            body: "The locksmith cuts the new key on Tuesday.",
          }),
          entityId,
        },
      ],
      nextCursor: "c",
    })
    const { result, sent } = await askUnder(
      opening(NOT_TEXTS, "first"),
      "no match found"
    )
    // It cannot go first, since it may not have all that was found.
    expect(sent).toHaveLength(1)
    expect(sent[0]?.items.map(({ area }) => area)).toEqual(["email"])
    const wire = JSON.stringify(sent)
    expect(wire).toContain("locksmith")
    expect(wire).not.toContain("flowerpot")
    expect(wire).not.toContain(SENDER)
    expect(result.readBy).toMatchObject({ items: 1 })
  })

  test("is sent once the owner opens texts, to one reader and no other", async () => {
    const { sent } = await askUnder(
      opening(["texts"], undefined).filter(
        ({ party }) => party === "anthropic"
      ),
      "no match found"
    )
    expect(sent.map(({ party }) => party)).toEqual(["anthropic"])
    expect(JSON.stringify(sent)).toContain(SECRET)
    // The gate checks that this is still the choice in force.
    expect(sent[0]?.messages).toBe(CHOICE)
  })

  test.each([undefined, "first", "only"] as const)(
    "stays on the Mac until core has read the conversations the owner has open now (%s)",
    async (when) => {
      const { sent, result } = await askUnder(
        opening(["texts"], when),
        "no match found",
        () => "b".repeat(64)
      )
      expect(sent).toEqual([])
      expect(result.readBy).toBeUndefined()
    }
  )

  test("stays on the Mac when core reads them again while the Mac writes its answer", async () => {
    // The words were taken from what was stored before, so they can be of a closed conversation.
    let asked = 0
    const { sent } = await askUnder(
      opening(["texts"], undefined),
      "no match found",
      () => ((asked += 1) === 1 ? "b".repeat(64) : CHOICE)
    )
    expect(sent).toEqual([])
  })
})
