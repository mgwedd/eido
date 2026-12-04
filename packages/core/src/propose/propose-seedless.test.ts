import { afterEach, describe, expect, test } from "vitest"
import { readContextPack } from "../context/pack-store"
import { proposeIntents } from "./propose"
import { harness, seedNewsletters, type Harness } from "./propose.test-support"

let h: Harness | undefined
afterEach(async () => {
  await h?.close()
  h = undefined
})

const todoReply = JSON.stringify({ result: "intents", intents: [] })

describe("a request about no document", () => {
  test("is asked of the model with an empty context pack, even when the index holds mail", async () => {
    h = await harness({ replies: [todoReply] })
    seedNewsletters(h.db)
    const result = await proposeIntents(
      { id: "req-1", text: "Remind me to call Cleo" },
      h.deps
    )
    expect(result.status).toBe("empty")
    const sent = h.completions()[0]?.messages.at(-1)?.content ?? ""
    expect(sent).not.toContain("Weekly digest")
    expect(sent).not.toContain("Cleo Varn")
  })

  test("stores the empty pack under a stable id, with no member", async () => {
    h = await harness({ replies: [todoReply, todoReply] })
    const request = { id: "req-1", text: "Remind me to call Cleo" }
    await proposeIntents(request, h.deps)
    await proposeIntents({ ...request, id: "req-2" }, h.deps)
    const rows = h.db
      .prepare("SELECT id, members_json FROM context_packs")
      .all()
    expect(rows).toHaveLength(1)
    expect(JSON.parse(String(rows[0]?.["members_json"]))).toEqual([])
    expect(readContextPack(h.db, String(rows[0]?.["id"]))).toMatchObject({
      members: [],
    })
  })

  test("refuses a reply draft, which needs a seed to hold the draft to its thread", async () => {
    h = await harness({ replies: [todoReply] })
    const result = await proposeIntents(
      {
        id: "req-1",
        text: "Draft a reply",
        kinds: ["email.draft"],
        replyDraft: true,
      },
      h.deps
    )
    expect(result).toMatchObject({ status: "refused", reason: "no_reply_seed" })
    expect(h.completions()).toEqual([])
  })
})
