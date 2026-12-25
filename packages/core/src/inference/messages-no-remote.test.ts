import type {
  GateInferenceRemoteRequest,
  GateInferenceRoutes,
  GateMessagesSyncPage,
} from "@eido/schemas"
import { describe, expect, test } from "vitest"
import { assembleContext } from "../context/assemble"
import { packParts } from "../context/pack-store"
import { syncMessages } from "../connectors/messages/sync"
import { openIndex } from "../index/schema"
import { search } from "../index/search"
import { plainContent } from "./fence"
import type { PromptPart } from "./fence"
import { createRemoteClient } from "./remote"
import { createRoutedClient } from "./router"
import type { InferenceRequest, ModelClient } from "./types"

// ADR 0012 and ADR 0017: message content never leaves the Mac, even when the owner signed a
// bucket that sends the task kind to a vendor. The message travels the real path: synced into
// the index, assembled into a pack, fenced, and sent as prompt parts.

const SECRET = "the spare key sits under the third flowerpot"
const CHAT = "iMessage;-;jordan@example.invalid"

const syncPage: GateMessagesSyncPage = {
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

describe("message material and remote inference", () => {
  test("a vendor bucket for the kind still answers locally, and the gate never sees the text", async () => {
    const db = openIndex(":memory:")
    await syncMessages({
      db,
      client: {
        sync: () => Promise.resolve(syncPage),
        present: (req) => Promise.resolve({ present: [...req.guids] }),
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

    const remoteCalls: GateInferenceRemoteRequest[] = []
    const local: InferenceRequest[] = []
    const localClient: ModelClient = {
      complete(req) {
        local.push(req)
        return Promise.resolve({
          text: "answered on the Mac",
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
          kinds: ["ask.answer"],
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

    const reply = await client.complete({
      kind: "ask.answer",
      system: "Answer from the material.",
      messages: [{ role: "user", content: ["Where is the key?", ...parts] }],
    })

    expect(remoteCalls).toEqual([])
    expect(reply.text).toBe("answered on the Mac")
    expect(local).toHaveLength(1)
  })
})
