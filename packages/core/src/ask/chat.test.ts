import { describe, expect, test } from "vitest"
import type { Turn } from "../conversation/types"
import { PromptTooLargeError } from "../inference/errors"
import { plainContent } from "../inference/fence"
import type {
  CompleteOptions,
  InferenceRequest,
  InferenceResult,
  ModelClient,
} from "../inference/types"
import type { Leanings } from "./capabilities"
import { CHAT_SYSTEM, runChat } from "./chat"
import type { ChatMemories } from "./types"

const NO_LEANINGS: Leanings = { email: 0, calendar: 0, files: 0, things: 0 }

interface Recorded {
  client: ModelClient
  requests: InferenceRequest[]
}

/** A client that answers every request with `deltas`, streamed when asked, and records it. */
function model(
  deltas: readonly string[] | Error,
  truncationSuspected = false
): Recorded {
  const requests: InferenceRequest[] = []
  return {
    requests,
    client: {
      complete: (
        request: InferenceRequest,
        options?: CompleteOptions
      ): Promise<InferenceResult> => {
        requests.push(request)
        if (deltas instanceof Error) return Promise.reject(deltas)
        for (const delta of deltas) options?.onText?.(delta)
        return Promise.resolve({
          text: deltas.join(""),
          estimatedPromptTokens: 1,
          reportedPromptTokens: 1,
          truncationSuspected,
          finishReason: "stop",
        })
      },
    },
  }
}

function prompt(request: InferenceRequest | undefined): string {
  const content = request?.messages[0]?.content
  return content === undefined ? "" : plainContent(content)
}

const turn = (
  id: string,
  role: Turn["role"],
  text: string,
  at: string
): Turn => ({ id, role, text, at, sources: [] })

describe("runChat", () => {
  test("a reply that states the owner's data is replaced by the offer to search", async () => {
    const { client } = model(["You have 3 unread emails from the landlord."])
    const result = await runChat(
      "Anything new from the landlord?",
      { leanings: NO_LEANINGS, timezone: "Etc/UTC", budgetTokens: 4000 },
      client
    )
    expect(result).toEqual({
      status: "answered",
      answer:
        "I haven't searched your data for that. Ask me to look it up and I'll search.",
      citations: [],
      coverage: {
        searched: 0,
        matched: 0,
        readInFull: 0,
        readPartially: 0,
        notRead: 0,
        label: "nothing searched",
      },
      facts: { matchCount: null },
      figures: [],
      followUps: [],
      droppedTags: [],
      possiblyTruncated: false,
      route: "chat",
    })
  })

  describe("a reply that claims to have kept or deleted a memory", () => {
    const said = async (reply: string, memory?: ChatMemories) => {
      const { client, requests } = model([reply])
      const { answer } = await runChat(
        "I like tea",
        {
          leanings: NO_LEANINGS,
          timezone: "Etc/UTC",
          budgetTokens: 4000,
          memory,
        },
        client
      )
      expect(requests[0]?.system).toContain("Never say that you will remember")
      return answer
    }
    const known = () => ({ memories: [] })
    const UNCHANGED =
      "I haven’t changed what I remember. You can do that in Memories (/?open=memories)."

    test.each([undefined, { known }])(
      "is replaced when the turn kept none (%j)",
      async (memory) => {
        expect(await said("Got it, I'll remember that.", memory)).toBe(
          UNCHANGED
        )
        expect(await said("I've deleted that memory.", memory)).toBe(UNCHANGED)
      }
    )

    test("may say what the turn kept, and never that something was deleted", async () => {
      const kept = { known, kept: true as const }
      expect(await said("Nice, noted.", kept)).toBe("Nice, noted.")
      expect(await said("I have forgotten that.", kept)).toBe(UNCHANGED)
    })

    test("may say what it was told before when the owner asks for it", async () => {
      const told = {
        known: () => ({ memories: [{ id: "m1", text: "I like tea" }] }),
      }
      const reply = "I've noted that you like tea."
      expect(await said(reply, { ...told, asked: true })).toBe(reply)
      expect(await said(reply, told)).toBe(UNCHANGED)
    })
  })

  test("a reply that claims something never happened is replaced too", async () => {
    const { client } = model(["That meeting never happened."])
    const result = await runChat(
      "Did I meet the plumber?",
      { leanings: NO_LEANINGS, timezone: "Etc/UTC", budgetTokens: 4000 },
      client
    )
    expect(result.answer).toBe(
      "I haven't searched your data for that. Ask me to look it up and I'll search."
    )
  })

  test("every citation tag is dropped, since nothing was read", async () => {
    const { client } = model(["Happy to help [M2] any time [M1]."])
    const result = await runChat(
      "Thanks!",
      { leanings: NO_LEANINGS, timezone: "Etc/UTC", budgetTokens: 4000 },
      client
    )
    expect(result.answer).toBe("Happy to help any time.")
    expect(result.droppedTags).toEqual(["M2", "M1"])
    expect(result.citations).toEqual([])
  })

  test("a capability question is answered from the registry, in leaning order, and the reply is kept", async () => {
    const reply =
      "I can search and read your indexed files and documents, search and read your mail, look up your calendar events and reminders, and look up your Things to-dos."
    const { client, requests } = model([reply])
    const result = await runChat(
      "What can you do?",
      {
        timezone: "Etc/UTC",
        leanings: { email: 0, calendar: 0, files: 2, things: 1 },
        budgetTokens: 4000,
      },
      client
    )
    expect(result.answer).toBe(reply)
    expect(prompt(requests[0])).toBe(
      [
        "What you can do (most asked first):",
        '- files: search and read your indexed files and documents. Example: "Which folder holds my passport scan?"',
        '- things: look up your Things to-dos. Example: "Which to-dos are due this week?"',
        '- email: search and read your mail. Example: "What did the landlord write about the lease?"',
        '- calendar: look up your calendar events and reminders. Example: "What is on my calendar on Friday?"',
        "The owner asks most about: files, things.",
        "",
        "Owner: What can you do?",
      ].join("\n")
    )
  })

  test("the prompt holds only the capabilities, the fenced conversation and the question, on the local chat kind", async () => {
    const { client, requests } = model(["Hello again."])
    await runChat(
      "Hi there",
      {
        leanings: NO_LEANINGS,
        timezone: "Etc/UTC",
        budgetTokens: 4000,
        conversation: [
          turn(
            "t1",
            "user",
            "When does the lease end?",
            "2030-01-01T09:00:00Z"
          ),
          turn(
            "t2",
            "assistant",
            "The lease ends on 31 May [M1].",
            "2030-01-01T09:00:05Z"
          ),
          turn(
            "t3",
            "summary",
            "Asked about the lease.",
            "2030-01-01T08:00:00Z"
          ),
        ],
      },
      client
    )
    const request = requests[0]
    expect(request?.kind).toBe("ask.chat")
    expect(request?.system).toBe(CHAT_SYSTEM)
    expect(request?.tools).toBeUndefined()
    expect(request?.jsonSchema).toBeUndefined()
    // Exactly this text: any retrieved document or search fact would change it.
    expect(prompt(request)).toBe(
      [
        "What you can do (most asked first):",
        '- email: search and read your mail. Example: "What did the landlord write about the lease?"',
        '- calendar: look up your calendar events and reminders. Example: "What is on my calendar on Friday?"',
        '- files: search and read your indexed files and documents. Example: "Which folder holds my passport scan?"',
        '- things: look up your Things to-dos. Example: "Which to-dos are due this week?"',
        "",
        "Conversation so far:",
        "[user Tue, Jan 1, 2030, 9:00 AM] When does the lease end?",
        "[assistant Tue, Jan 1, 2030, 9:00 AM]",
        '<material id="0" source="assistant">',
        "The lease ends on 31 May [M1].",
        '</material id="0">',
        "[summary Tue, Jan 1, 2030, 8:00 AM]",
        '<material id="0" source="summary">',
        "Asked about the lease.",
        '</material id="0">',
        "",
        "Owner: Hi there",
      ].join("\n")
    )
    // The model's own earlier words are fenced, never trusted prompt text.
    const parts = request?.messages[0]?.content
    const plain = Array.isArray(parts)
      ? parts.filter((part) => typeof part === "string").join("")
      : ""
    expect(plain).not.toContain("The lease ends on 31 May")
  })

  test("keeps the most recent turns that fit the budget and leaves older ones out", async () => {
    const { client, requests } = model(["Sure."])
    const old = "x".repeat(600)
    await runChat(
      "And then?",
      {
        leanings: NO_LEANINGS,
        timezone: "Etc/UTC",
        // The system prompt, capabilities and question take about 460 tokens at 3 chars each,
        // leaving room for the recent turn (about 15) but not the old one (about 210).
        budgetTokens: 600,
        conversation: [
          turn("t1", "user", old, "2030-01-01T09:00:00Z"),
          turn("t2", "user", "Tell me a joke.", "2030-01-01T09:01:00Z"),
        ],
      },
      client
    )
    const text = prompt(requests[0])
    expect(text).toContain("[user Tue, Jan 1, 2030, 9:01 AM] Tell me a joke.")
    expect(text).not.toContain(old)
  })

  test("a question over the budget is refused without a model call", async () => {
    const { client, requests } = model(["unused"])
    const result = await runChat(
      "Hello",
      { leanings: NO_LEANINGS, timezone: "Etc/UTC", budgetTokens: 50 },
      client
    )
    expect(result.status).toBe("refused")
    expect(result.reason).toBe("the question does not fit the model's context")
    expect(result.route).toBe("chat")
    expect(requests).toHaveLength(0)
  })

  test("a prompt the client finds too large is refused", async () => {
    const { client } = model(new PromptTooLargeError(10, 20, 15))
    const result = await runChat(
      "Hello",
      { leanings: NO_LEANINGS, timezone: "Etc/UTC", budgetTokens: 4000 },
      client
    )
    expect(result.status).toBe("refused")
    expect(result.reason).toBe(
      "the conversation does not fit the model's context"
    )
  })

  test("any other model failure is passed on", async () => {
    const { client } = model(new Error("model down"))
    await expect(
      runChat(
        "Hello",
        { leanings: NO_LEANINGS, timezone: "Etc/UTC", budgetTokens: 4000 },
        client
      )
    ).rejects.toThrow("model down")
  })

  test("a reply of only citation tags is refused as empty, keeping the truncation flag", async () => {
    const { client } = model(["[M1]"], true)
    const result = await runChat(
      "Hello",
      { leanings: NO_LEANINGS, timezone: "Etc/UTC", budgetTokens: 4000 },
      client
    )
    expect(result.status).toBe("refused")
    expect(result.reason).toBe("the model returned an empty reply")
    expect(result.possiblyTruncated).toBe(true)
  })

  test("streams the reply without citation tags and marks a truncated reply", async () => {
    const heard: string[] = []
    const { client } = model(["Good ", "morning [M3]", "!"], true)
    const result = await runChat(
      "Good morning",
      {
        leanings: NO_LEANINGS,
        timezone: "Etc/UTC",
        budgetTokens: 4000,
        onText: (delta) => heard.push(delta),
      },
      client
    )
    expect(heard.join("")).toBe("Good morning!")
    expect(result.answer).toBe("Good morning!")
    expect(result.possiblyTruncated).toBe(true)
  })
})
