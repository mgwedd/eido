import { describe, expect, test } from "vitest"
import { smallTalkTopic } from "./small-talk"

describe("smallTalkTopic", () => {
  test.each([
    ["hi", "greeting"],
    ["Hello!", "greeting"],
    ["  Hey   there, Eido ", "greeting"],
    ["Good evening.", "greeting"],
    ["Thank you very much!", "thanks"],
    ["thanks \u{1F44D}", "thanks"],
    ["What can you do?", "capabilities"],
    ["how can you help me", "capabilities"],
  ])("%s is %s", (message, topic) => {
    expect(smallTalkTopic(message)).toBe(topic)
  })

  test.each([
    "Hi, any new mail?",
    "Hello, what is on my calendar?",
    "thanks, now show my tasks",
    "hey what do I owe",
    "Thank you Priya",
    "hi Sam",
    "Did Sam say thanks?",
    "What can you do about the invoice?",
    "what can you do with my to-dos",
    "good morning, what's today",
    "how can you help me pay rent",
    "thanks 100",
    "Eido",
    "ok",
    "yes",
    "",
    "constructor",
  ])("%s takes the normal route", (message) => {
    expect(smallTalkTopic(message)).toBeNull()
  })
})
