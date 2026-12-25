import { expect, test } from "vitest"
import { asksAboutMemories, asksToForget } from "./memories"

const forgets = (message: string): boolean =>
  asksToForget(message, {
    memories: [
      { id: "m1", text: "I like tea, coffee and jam" },
      { id: "m2", text: "I am allergic to peanuts" },
      { id: "m3", text: "No lunch before noon" },
    ],
  })

test.each([
  "Forget that I like tea",
  "forget that",
  "Please forget I'm allergic to peanuts, thanks!",
  "Can you forget that I like tea?",
  "Forget that I like tea, coffee and jam.",
  "Forget that I like tea and that I hate jam",
  "Forget that I like tea. Forget how I take my coffee too.",
  "Forget everything about me",
  "Forget what I said about lunch",
  "Stop remembering my coffee",
  "Delete all my memories, please",
  "Erase the memory about my allergy",
  "forget about tea",
  "Actually, forget that I like tea",
  "Delete what you know about my allergy",
  "Remove my allergy",
  "Delete the note about peanuts",
  "Please don't remember my allergy any more",
  "Drop the memory of my allergy",
  "I want you to forget that I like tea",
  "Delete my tea preference",
  "Remove that from your memory",
  "Wipe your memory",
  "You can forget tea now",
  "Forget my peanut allergy",
])("%j only wants something forgotten", (message) => {
  expect(forgets(message)).toBe(true)
})

test.each([
  "Forget my last question, when is my dentist appointment?",
  "Forget my last question when is my dentist appointment",
  "Forget what I said about lunch and book a table for two",
  "Forget I asked. Is the lease signed?",
  "Forget I asked",
  "Please forget my dentist appointment and move it to Friday",
  "Forget that, I need a table for two",
  "Forget what I said, what is on my calendar?",
  "Forget everything - when does the lease end?",
  "Forget that I like tea\nWhat is due today?",
  "Forget that I like tea; mail Cleo that I agree",
  "Delete the memory card photos",
  "Clear the memory on my phone",
  "Did I forget my keys?",
  "Forget my dentist appointment",
  "Forget the tea order",
  "Delete the lunch tomorrow",
  "Delete my mails about tea",
  "Delete the tea to-do",
  "Drop jam",
  "Delete my seat preference",
  "Forget about it",
  "Forget that I need to buy milk",
  "Forget all the meetings tomorrow",
  "Forget everything about the lease",
  `Forget what I said ${"about lunch ".repeat(30)}`,
  "",
])("%j asks for something else as well, or only for that", (message) => {
  expect(forgets(message)).toBe(false)
})

test.each([
  "What do you know about me?",
  "What do you remember about me?",
  "what do you remember",
  "Eido, what else do you know about me?",
  "What do you know about how I like my mails?",
  "What do I like for breakfast?",
  "Which tea do I like? Thanks",
  "Do I like tea and coffee?",
  "Do I like the window seat?",
  "How do I take my coffee?",
  "What are my preferences?",
  "What have I told you to remember?",
])("%j asks about the memories", (message) => {
  expect(asksAboutMemories(message)).toBe(true)
})

test.each([
  "What do you know about me and the Smith lease?",
  "What do you remember about me, and when is the lease due?",
  "What do I like about the lease Cleo sent?",
  "Do I avoid the penalty if I pay the invoice by May?",
  "Do I avoid the penalty?",
  "Do I like the offer Kai sent?",
  "Do I like this draft?",
  "How do I take my car to the garage?",
  "What do I like for breakfast? And what is due today?",
  "What do you know about the Smith lease?",
  "What do I like for breakfast and book a table for two",
  "",
])("%j asks about something else as well, or only about that", (message) => {
  expect(asksAboutMemories(message)).toBe(false)
})
