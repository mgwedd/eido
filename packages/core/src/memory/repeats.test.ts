import { expect, test } from "vitest"
import { repeatedIn } from "./repeats"

const repeats = (memory: string, text: string): boolean =>
  repeatedIn([{ text: memory }])(text).length > 0

test.each([
  ["I am allergic to peanuts", "Forget that I am allergic to peanuts"],
  ["I am allergic to peanuts", "I'm allergic to peanuts, are they nuts?"],
  ["I am allergic to peanuts", "Are peanuts something I'm allergic to?"],
  ["I am allergic to peanuts", "Noted: YOU ARE ALLERGIC\nto peanuts."],
  ["I am allergic to peanuts", "Since you’re allergic to every peanut, no."],
  ["I am allergic to peanuts and shellfish", "I'm allergic to peanuts, right?"],
  ["I don't eat meat", "You do not eat meat."],
  ["I can't stand coriander", "why is it that I cannot stand coriander"],
  ["I like tea", "Do I like tea?"],
  ["I like tea", "Forget that I really like green tea"],
  ["Call me Al", "They still call me Al."],
  ["My wife is Dana", "When does my wife Dana land?"],
  ["I am vegetarian", "I'm vegetarian. Where can I eat?"],
  ["No meetings before 10", "Why are there no meetings before 10:00?"],
  [
    "My daughter Mia starts at the Hillside school in September",
    "What do I pack? Mia starts at the Hillside school soon",
  ],
  ["I like it that way", "You told me: I like it that way"],
  ["I have diabetes", "What can I eat with my diabetes?"],
  ["No meetings before 10am", "Forget that I want no meetings before 10 am"],
  ["No meetings before 10am", "Why are there no meetings before 10:00?"],
  ["No calls after 2pm", "I said no calls after 14:00"],
  ["No calls after 2pm", "I said no calls after 2"],
  ["No calls after 14:30", "I said no calls after 2:30 pm"],
  ["No calls after 2 o'clock", "I said no calls after 2 p.m."],
  ["No calls at noon", "I said no calls at 12:00"],
  ["No calls after 2:30 p.m.", "I said no calls after 14:30"],
  ["I weigh 80kg", "Is 80 kg fine for me? I weigh that"],
  ["I'm divorced", "Which tax form do I need as a divorced person?"],
  ["My budget is 1250", "Which boat fits my budget of 1,250?"],
  ["My wife's name is Dana", "What should I get my wife Dana?"],
  ["I am allergic to peanuts", "What can I eat with my peanut allergy?"],
  ["J'aime le thé à la menthe", "Oublie que j'aime le the à la menthe"],
  ["私は緑茶が好きです", "「私は緑茶が好きです」は忘れて"],
])("%j is repeated by %j", (memory, text) => {
  expect(repeats(memory, text)).toBe(true)
})

test.each([
  ["I like tea", "Is tea healthy?"],
  ["I like tea", "What would I like to know about the history of tea?"],
  ["I like green tea", "Is green tea healthy?"],
  ["I am vegetarian", "Find a vegetarian restaurant near the station"],
  ["No meetings before 10", "Do I have a meeting at 10?"],
  ["I am allergic to peanuts", "Are peanuts nuts?"],
  ["Call me Al", "Did Al call?"],
  ["My wife is Dana", "Who is Dana?"],
  ["I work on Tuesdays", "Which work is due this Tuesday?"],
  [
    "My daughter Mia starts at the Hillside school in September",
    "What is due in September?",
  ],
  ["I like it", "What is it like?"],
  ["No meetings on Fridays", "What meetings are on Friday?"],
  ["No meetings on Fridays", "Do I have a meeting on Friday?"],
  ["I hate mail from Cleo", "Is there new mail from Cleo?"],
  ["I like lunch on Fridays", "Who comes to lunch on Friday?"],
  [
    "I like green tea",
    "I like green walls and a big kitchen with a lot of light. Can I grow tea there?",
  ],
])("%j is not repeated by %j", (memory, text) => {
  expect(repeats(memory, text)).toBe(false)
})

test("finds each of several memories that one text holds, and no other", () => {
  const tea = { text: "I like tea" }
  const rhymes = { text: "I prefer rhymes" }
  expect(
    repeatedIn([tea, { text: "I like jam" }, rhymes])(
      "I like tea, and I prefer rhymes."
    )
  ).toEqual([tea, rhymes])
})
