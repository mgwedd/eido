import type {
  GateInferenceRemoteRequest,
  GateInferenceRoutes,
  GateMessagesSyncPage,
} from "@eido/schemas"
import { describe, expect, test } from "vitest"
import { assembleContext } from "../context/assemble"
import { packParts } from "../context/pack-store"
import {
  TOBIN,
  TOBIN_CHAT,
  nameMira,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { syncMessages } from "../connectors/messages/sync"
import { openIndex } from "../index/schema"
import { search } from "../index/search"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { syncTextObligations } from "../obligations/texts"
import { prepareReplies } from "../prepared/prepare"
import { NOW, depsFor } from "../prepared/prepared.test-support"
import { plainContent } from "./fence"
import type { PromptPart } from "./fence"
import { createInferenceQueue } from "./queue"
import { createRemoteClient } from "./remote"
import { createRoutedClient } from "./router"
import type { InferenceRequest, ModelClient } from "./types"

// ADR 0012 and ADR 0017: message content never leaves the Mac, even when the owner signed a
// bucket that sends the task kind to a vendor. The message travels the real path: synced into
// the index, assembled into a pack, fenced, and sent as prompt parts.

const SECRET = "the spare key sits under the third flowerpot"
const CHAT = "iMessage;-;jordan@example.invalid"

const syncPage: GateMessagesSyncPage = {
  choice: "a".repeat(64),
  conversations: [CHAT],
  messages: [
    {
      rowid: 1,
      guid: "g-secret",
      chat: CHAT,
      service: "iMessage",
      sender: "jordan@example.invalid",
      fromMe: false,
      sentAt: "2026-11-04T18:30:00Z",
      content: { kind: "text", text: `Reminder: ${SECRET}` },
      attachments: [],
    },
  ],
  nextCursor: { rowid: 1, changedAt: "0" },
  more: false,
}

const textOf = (part: PromptPart): string =>
  typeof part === "string" ? part : ""

/** A routed client whose signed bucket sends these kinds to a vendor, with what each side was asked. */
function vendorFor(
  kinds: GateInferenceRoutes["buckets"][number]["kinds"],
  answer: string
) {
  const remoteCalls: GateInferenceRemoteRequest[] = []
  const local: InferenceRequest[] = []
  const localClient: ModelClient = {
    complete(req) {
      local.push(req)
      return Promise.resolve({
        text: answer,
        estimatedPromptTokens: 1,
        reportedPromptTokens: 1,
        truncationSuspected: false,
        finishReason: "stop",
      })
    },
  }
  const routes: GateInferenceRoutes = {
    buckets: [
      {
        name: "answers",
        kinds,
        provider: { vendor: "anthropic", model: "model-a" },
      },
    ],
  }
  const client = createRoutedClient({
    local: localClient,
    remote: createRemoteClient({
      remote: (req) => {
        remoteCalls.push(req)
        return Promise.resolve({
          text: "answered remotely",
          bucket: "answers",
          vendor: "anthropic",
          model: "model-a",
          inputTokens: 1,
          outputTokens: 1,
        })
      },
    }),
    routes: () => Promise.resolve(routes),
    log: () => undefined,
  })
  return { client, remoteCalls, local }
}

describe("message material and remote inference", () => {
  test("a vendor bucket for the kind still answers locally, and the gate never sees the text", async () => {
    const db = openIndex(":memory:")
    await syncMessages({
      db,
      client: {
        sync: () => Promise.resolve(syncPage),
      },
      entities: { getDefaultEntityId: () => Promise.resolve(null) },
    })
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

    // The message is material: fenced as a message, and absent from every trusted text part.
    expect(plainContent(parts, "pack")).toContain(
      `<material id="pack" source="message" from="jordan@example.invalid" date="Wed, Nov 4, 2026, 6:30 PM">\nReminder: ${SECRET}\n</material id="pack">`
    )
    expect(parts.map(textOf).join("")).not.toContain("flowerpot")

    const { client, remoteCalls, local } = vendorFor(
      ["ask.answer"],
      "answered on the Mac"
    )

    const reply = await client.complete({
      kind: "ask.answer",
      system: "Answer from the material.",
      messages: [{ role: "user", content: ["Where is the key?", ...parts] }],
    })

    expect(remoteCalls).toEqual([])
    expect(reply.text).toBe("answered on the Mac")
    expect(local).toHaveLength(1)
  })

  test("the brief and the drafts of a conversation are written on the Mac too", async () => {
    const { db, property } = await ledgerFixture()
    const at = "2030-03-01T10:00:00Z"
    await syncTexts(db, property.id, [
      text("waits", at, `Reminder: ${SECRET}`),
      text("asks", at, `Can you check that ${SECRET}?`, {
        chat: TOBIN_CHAT,
        sender: TOBIN,
      }),
    ])
    nameMira(db)
    await syncTextObligations(NOW, {
      db,
      ownerName: "",
      timezone: "Etc/UTC",
      excludeSenders: [],
    })
    const { client, remoteCalls, local } = vendorFor(
      ["reply.prepare"],
      JSON.stringify({
        topic: "Spare key",
        summary: ["It is about a key."],
        ask: null,
        deadline: null,
        options: [{ outcome: "Answer", body: "Will do" }],
      })
    )
    const run = await prepareReplies(
      depsFor(db, {
        queue: createInferenceQueue(client),
        requests: [],
        prompts: [],
      }),
      new AbortController().signal
    )
    expect(run).toEqual({ prepared: 2, failed: 0 })
    expect(local.map(({ kind }) => kind)).toEqual([
      "reply.prepare",
      "reply.prepare",
    ])
    for (const { messages } of local)
      expect(
        messages.map(({ content }) => plainContent(content)).join()
      ).toContain("flowerpot")
    expect(remoteCalls).toEqual([])
    db.close()
  })
})
