// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  BRIEF_ROUTINE,
  type GateRoutine,
  type GateRoutinesView,
} from "@eido/schemas"
import { RoutineDraft } from "../components/routines/routine-draft"
import RoutinesThing from "../components/things/routines"
import { useWorkChanged } from "../hooks/use-work-changed"
import {
  everything,
  gmailOnly,
  plants,
  proposals,
  rentNote,
  roundUp,
  routineRuns,
  ROUTINES_NOW,
  routinesHash,
  routinesView,
  suggestedRoutine,
  twoAccounts,
} from "./fixtures/routines"
import { answerFetch, cardPage, type Asked } from "./thing-harness"
import { waitUntil } from "./wait-until"

const page = cardPage()
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(ROUTINES_NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

type Answers = Readonly<
  Record<string, object | ((asked: Asked) => unknown) | undefined>
>
const isAnswer = (value: unknown): value is (asked: Asked) => unknown =>
  typeof value === "function"

/** A gate and a core with these routines, where a save puts what it is sent in force. */
function serve(
  start: GateRoutinesView = routinesView(undefined, {
    proposals: [...proposals],
  }),
  over: Answers = {}
) {
  let view = start
  const answers: Answers = {
    "/api/gate/routines": () => view,
    "/api/gate/routines/save": ({ body }: Asked) => {
      const { routines } = body as { routines: GateRoutine[] }
      view = routinesView(routines, { proposals: view.proposals })
      return view
    },
    "/api/gate/connector-settings": gmailOnly,
    "/api/core/routines": routineRuns,
    ...over,
  }
  const asked = answerFetch((request) => {
    const answer = answers[request.path]
    return isAnswer(answer) ? answer(request) : answer
  })
  return {
    saves: () =>
      asked
        .filter(({ path }) => path === "/api/gate/routines/save")
        .map(({ body }) => body),
    sent: (path: string) =>
      asked.filter((one) => one.path === path).map(({ body }) => body),
  }
}

const show = (params: Record<string, string> = {}) =>
  page.show(<RoutinesThing params={params} size="card" />)

/** The control a label names, as a person finds it. */
function field(label: string): HTMLInputElement | HTMLTextAreaElement {
  const found = [...page.el().querySelectorAll("label")].find(
    (one) => one.textContent === label
  )
  const control =
    found &&
    page.el().querySelector(`[id="${found.getAttribute("for") ?? ""}"]`)
  if (
    control instanceof HTMLInputElement ||
    control instanceof HTMLTextAreaElement
  )
    return control
  throw new Error(`no field ${label}`)
}
async function fill(label: string, value: string) {
  const control = field(label)
  const proto =
    control instanceof HTMLInputElement
      ? HTMLInputElement.prototype
      : HTMLTextAreaElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(control, value)
    control.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await page.settle()
}
/** Opens the blank that reads so. */
const openBlank = async (text: string) => {
  const blank = [
    ...page.el().querySelectorAll<HTMLElement>("[data-place]"),
  ].find((one) => one.textContent.replace(/[,.]$/, "") === text)
  if (blank === undefined) throw new Error(`no blank ${text}`)
  act(() => blank.click())
  await page.settle()
}
const sentence = () => page.el().querySelector("[data-sentence]")?.textContent
const isOff = (name: string) => page.get(name).hasAttribute("disabled")
const said = () => document.activeElement?.textContent
const ALL = [BRIEF_ROUTINE, rentNote, plants, roundUp]
const HASH = routinesHash(ALL)
/** The whole list with one routine changed, as it has to be sent. */
const listWith = (changed: GateRoutine) =>
  ALL.map((one) => (one.id === changed.id ? changed : one))

describe("the list", () => {
  test("says how each routine stands, with what Claude suggests first", async () => {
    serve(
      routinesView(undefined, {
        proposals: [...proposals],
        suggested: [suggestedRoutine],
      })
    )
    await show()
    expect(page.rows("Routines")).toEqual([
      "Reply to the surveyorClaude suggests it. Nothing runs until you turn it on.Look",
      "Morning briefEvery day at 7:00 AMTomorrow",
      "Note to the landlordOn the 1st of every month at 9:00 AMJan 1",
      "Water the plantsOn Mondays at 8:00 AM1 waits",
      "Friday round-upOn Fridays at 4:00 PMDid not run",
    ])
    expect(
      [...page.el().querySelectorAll("li [data-mark]")].map((mark) =>
        mark.getAttribute("data-mark")
      )
    ).toEqual(["waits", "so", "so", "waits", "stopped"])
  })

  test("says what is paused, has ended or waits for something with no date", async () => {
    const bill: GateRoutine = {
      ...plants,
      id: "bill",
      name: "Bill",
      when: { type: "bill", daysBefore: 0, time: "09:00" },
    }
    const state = { runs: 0, history: [] }
    serve(
      routinesView([{ ...rentNote, on: false }, plants, everything, bill]),
      {
        "/api/core/routines": {
          timezone: "America/New_York",
          routines: [
            { id: rentNote.id, ...state },
            { id: plants.id, ...state, ended: "date" },
            { id: everything.id, ...state },
            { id: bill.id, ...state },
          ],
        },
      }
    )
    await show()
    expect(
      page.rows("Routines").map((row) => row.replace(/^.*(?:AM|mine)/, ""))
    ).toEqual(["Paused", "Ended", "When it comes", "When one is due"])
  })

  test("without the saved ones it says so, and that a save starts anew", async () => {
    serve(routinesView([BRIEF_ROUTINE], { verified: false }))
    await show()
    expect(page.alert()).toBe(
      "eido could not read your saved routines, so only the morning brief runs. Saving one here starts a new list."
    )
  })

  test("with core down the routines stay, and when they run can be asked again", async () => {
    let up = false
    serve(undefined, {
      "/api/core/routines": () => (up ? routineRuns : undefined),
    })
    await show()
    expect(page.alert()).toBe("When they run could not be read.")
    expect(page.text()).toContain("Note to the landlord")
    up = true
    await page.press("Retry")
    expect(page.alert()).toBeNull()
    expect(page.text()).toContain("Tomorrow")
  })

  test("a full list takes no more", async () => {
    serve(
      routinesView(
        Array.from({ length: 40 }, (_, n) => ({
          ...plants,
          id: `r-${String(n)}`,
        }))
      )
    )
    await show()
    expect(page.find("New routine")).toEqual([])
    expect(page.text()).toContain("There is room for 40 routines.")
  })

  test("a link to a routine that is gone says so", async () => {
    serve()
    await show({ routine: "long-gone" })
    expect(page.text()).toContain("That routine is no longer here.")
    await page.press("Water the plants")
    await page.press("All routines")
    expect(page.text()).not.toContain("no longer here")
  })

  test("a routine only looked at takes what changed elsewhere", async () => {
    let view = routinesView()
    serve(undefined, { "/api/gate/routines": () => view })
    await show({ routine: rentNote.id })
    await openBlank("alert me")
    await page.press("Done")
    view = routinesView([{ ...rentNote, alert: false }])
    await page.comeBack()
    expect(sentence()).toContain("show it quietly")
    expect(page.find("Save")).toEqual([])
  })

  test("going into a routine and back leaves the focus where it was", async () => {
    serve()
    await show()
    await page.press("Water the plants")
    expect(page.title()).toBe("Water the plants")
    await page.press("All routines")
    expect(said()).toBe("Water the plants")
  })
})

describe("one routine", () => {
  test("shows its next email with the dates filled in and marked", async () => {
    serve()
    await show({ routine: rentNote.id })
    expect(sentence()).toBe(
      "On the 1st of every month at 9:00 AM, prepare an email to rowan@hill.example, then alert me, until I stop it."
    )
    const paper = page.el().querySelector("figure")
    expect(paper?.textContent).toContain("As it would be on January 1, 2027")
    expect(
      [...(paper?.querySelectorAll("mark") ?? [])].map((one) => one.textContent)
    ).toEqual(["January 2027", "January 2027", "January 5, 2027"])
    // Another coming run fills them in for its own day.
    await page.press("Feb 1")
    expect(paper?.textContent).toContain("Rent for February 2027")
  })

  test("shows in full what the sentence cuts or leaves out, and nothing twice", async () => {
    const question = `What came in about ${"the roof and ".repeat(8)}the lease?`
    let view = routinesView()
    const papers = async (steps: GateRoutine["steps"]) => {
      view = routinesView([{ ...rentNote, steps }])
      await page.comeBack()
      return [...page.el().querySelectorAll("figure")].map(
        (one) => one.textContent
      )
    }
    serve(undefined, { "/api/gate/routines": () => view })
    await show({ routine: rentNote.id })
    expect(
      await papers([
        { do: "ask", question },
        { do: "todo", title: "Call Rowan", notes: "Ask why", dueInDays: 3 },
        { do: "write", request: "a to-do for {month}" },
      ])
    ).toEqual([
      expect.stringContaining(question),
      expect.stringMatching(/Call Rowan.*January 4, 2027.*Ask why/),
      expect.stringContaining("a to-do for January 2027"),
    ])
    expect(
      await papers([
        { do: "ask", question: "What came in?" },
        { do: "todo", title: "Call Rowan" },
        { do: "write", request: "a to-do" },
      ])
    ).toEqual([])
  })

  test("a past run says what became of it, and opens it in full", async () => {
    serve()
    await show({ routine: rentNote.id })
    await page.press("Oct 1, Sent")
    expect(page.text()).toContain(
      "October 1, 2026 at 9:00 AM. It ran late, because your Mac was asleep."
    )
    await page.press("See it in full")
    expect(page.open).toHaveBeenCalledWith("done", {
      intent: `${rentNote.id}-2026-10-01`,
    })
  })

  test("a run that waits is what it opens with, and leads to the approval", async () => {
    serve()
    await show({ routine: plants.id })
    await page.press("Look at it")
    expect(page.open).toHaveBeenCalledWith("waiting", {
      intent: `${plants.id}-2026-12-21`,
    })
    await page.press("Dec 14, Left out")
    expect(page.text()).toContain("this routine leaves such a run out")
  })

  test("a run that waited is read again once its change was decided elsewhere", async () => {
    let runs = routineRuns
    serve(undefined, { "/api/core/routines": () => runs })
    let decided = () => {}
    function Elsewhere() {
      decided = useWorkChanged()
      return null
    }
    await page.show(
      <>
        <RoutinesThing params={{ routine: plants.id }} size="card" />
        <Elsewhere />
      </>
    )
    expect(page.text()).toContain("Look at it")
    runs = {
      ...routineRuns,
      routines: routineRuns.routines.map((one) =>
        one.id === plants.id ? { ...one, history: [] } : one
      ),
    }
    act(() => decided())
    await waitUntil(() => !page.text().includes("Look at it"), "it still waits")
  })

  test.each([
    ["ended", "The routine had ended by then."],
    ["newer", "A newer run came before this one could start."],
  ])("a run left out as %s says that", async (leftOut, why) => {
    const at = "2026-12-14T13:00:04.000Z"
    const history = [
      { slot: "2026-12-14", at, state: "skipped", leftOut, steps: [] },
    ]
    serve(undefined, {
      "/api/core/routines": {
        timezone: "America/New_York",
        routines: [{ id: plants.id, runs: 0, history }],
      },
    })
    await show({ routine: plants.id })
    await page.press("Dec 14, Left out")
    expect(page.text()).toContain(`December 14, 2026 at 8:00 AM. ${why}`)
    expect(page.text()).not.toContain("asleep")
  })

  test("a past run says what its steps were then, whatever the routine does now", async () => {
    serve(
      routinesView([
        {
          ...roundUp,
          steps: [{ do: "ask", question: "Is it going to rain?" }],
        },
      ])
    )
    await show({ routine: roundUp.id })
    const steps = () =>
      [...page.el().querySelectorAll("li div.font-medium")].map(
        ({ textContent }) => textContent
      )
    expect(steps()).toEqual([
      "Look up “What came in this week?”",
      "Add the to-do “Plan next week”",
    ])
    // One from before eido wrote the words down says only what kind each was.
    await page.press("Dec 11, Done")
    expect(steps()).toEqual(["Look something up", "To-do"])
    expect(page.text()).toContain("Nothing found")
  })

  test("what a run and a try found is text, and only a document eido used can be opened", async () => {
    const answer =
      "# Rowan\n[Pay here](https://pay.example/now) ![](https://pay.example/a.png)\n<img src=x> <a href='https://pay.example'>Pay</a> https://pay.example [M1] [M2]"
    const step = { do: "ask", outcome: "done", answer }
    const documentIds = ["a".repeat(64)]
    serve(undefined, {
      "/api/core/routines": {
        ...routineRuns,
        routines: [
          {
            id: roundUp.id,
            runs: 1,
            history: [
              {
                slot: "2026-12-18",
                at: "2026-12-18T21:00:04.000Z",
                state: "done",
                steps: [{ ...step, documentIds }],
              },
            ],
          },
        ],
      },
      "/api/core/routines/try": { steps: [step] },
    })
    const live = () =>
      [...page.el().querySelectorAll("a, img")].map((one) => [
        one.getAttribute("href"),
        one.getAttribute("aria-label"),
      ])
    const source = [
      `/?open=document&id=${"a".repeat(64)}`,
      "Source citation for: <img src=x> <a href='https://pay.example'>Pay</a> https://pay.example",
    ]
    await show({ routine: roundUp.id })
    await page.press("Dec 18, Done")
    expect(live()).toEqual([source])
    expect(page.text()).toContain(answer.replace("[M1]", "1"))
    await page.press("Try it once")
    expect(live()).toEqual([source])
    // A try names no documents, so it has no marks that lead nowhere.
    expect(page.text()).toContain(answer.replace(" [M1] [M2]", ""))
  })

  test("a run that broke says why, what it did do, and where to change that", async () => {
    serve()
    await show({ routine: roundUp.id })
    expect(page.text()).toContain("Your rules no longer allow it.")
    expect(page.text()).toContain("Rowan asked about the gutters 1.")
    expect(
      page.el().querySelector("a[href*='open=document']")?.getAttribute("href")
    ).toBe(`/?open=document&id=${"a".repeat(64)}`)
    await page.press("Open the rule")
    expect(page.open).toHaveBeenCalledWith("access", {
      thing: "area:todos",
      party: "eido",
    })
  })

  test.each([
    ["connection", "Open connections", "connections", { connector: "gmail" }],
    ["account", "Open connections", "connections", { connector: "gmail" }],
    [
      "rules",
      "Open the rule",
      "access",
      { thing: "area:email", party: "eido" },
    ],
    ["model", "Open AI model", "model", {}],
  ])("%s leads to %s", async (why, label, kind, params) => {
    serve(undefined, { "/api/core/routines": brokenBy(why) })
    await show({ routine: rentNote.id })
    await page.press(label)
    expect(page.open).toHaveBeenCalledWith(kind, params)
  })

  test("what passes by itself leads nowhere", async () => {
    serve(undefined, { "/api/core/routines": brokenBy("limit") })
    await show({ routine: rentNote.id })
    expect(page.text()).toContain("It had run too often that day.")
    expect(page.find("Open the rule")).toEqual([])
    expect(page.find("Open connections")).toEqual([])
  })

  test("all of its runs show when asked for", async () => {
    const history = Array.from({ length: 6 }, (_, n) => ({
      slot: `2026-0${String(n + 1)}-01`,
      at: `2026-0${String(n + 1)}-01T14:00:04.000Z`,
      state: "done",
      steps: [],
    })).reverse()
    serve(undefined, {
      "/api/core/routines": {
        timezone: "America/New_York",
        routines: [{ id: rentNote.id, runs: 6, history }],
      },
    })
    await show({ routine: rentNote.id })
    const runs = () => page.el().querySelectorAll("[data-run]").length
    const before = runs()
    await page.press("All 6 past runs")
    expect(runs()).toBe(before + 3)
  })

  test("one that has ended says why and shows no next run", async () => {
    serve(undefined, {
      "/api/core/routines": {
        timezone: "America/New_York",
        routines: [{ id: rentNote.id, runs: 3, ended: "runs", history: [] }],
      },
    })
    await show({ routine: rentNote.id })
    expect(page.text()).toContain(
      "It has ended, because it ran as often as you said."
    )
    expect(page.el().querySelector("[data-run]")).toBeNull()
  })
})

function brokenBy(why: string) {
  return {
    timezone: "America/New_York",
    routines: [
      {
        id: rentNote.id,
        runs: 1,
        history: [
          {
            slot: "2026-12-01",
            at: "2026-12-01T14:00:04.000Z",
            state: "done",
            steps: [{ do: "email", outcome: "not_run", why }],
          },
        ],
      },
    ],
  }
}

describe("changing a routine", () => {
  test("a tap saves the whole list with only that changed", async () => {
    const { saves } = serve()
    await show({ routine: rentNote.id })
    expect(page.find("Save")).toEqual([])
    await openBlank("alert me")
    await page.press("Show it quietly")
    await page.press("Done")
    // The blank it came from has the focus again.
    expect(said()).toBe("show it quietly,")
    expect(page.get("Save").dataset["strength"]).toBe("tap")
    await page.press("Save")
    expect(saves()).toEqual([
      { routines: listWith({ ...rentNote, alert: false }), replaces: HASH },
    ])
    expect(said()).toBe("Saved.")
    expect(page.find("Save")).toEqual([])
  })

  test("invariant: nothing a routine holds is lost or changed by opening all of it", async () => {
    const list = [BRIEF_ROUTINE, everything]
    const { saves } = serve(routinesView(list), {
      "/api/gate/connector-settings": twoAccounts,
    })
    await show({ routine: everything.id })
    const places = [...page.el().querySelectorAll("[data-place]")].map(
      (one) => one.textContent
    )
    expect(places).toHaveLength(7)
    for (const text of places) {
      await openBlank(text.replace(/[,.]$/, ""))
      await page.press("Done")
    }
    expect(page.find("Save")).toEqual([])
    await page.press("Rename, pause or delete")
    await page.press("Rename")
    await fill("Name", "All at once")
    await page.press("Done")
    await page.press("Save")
    expect(saves()).toEqual([
      {
        routines: [BRIEF_ROUTINE, { ...everything, name: "All at once" }],
        replaces: routinesHash(list),
      },
    ])
  })

  test("a time can be every part the gate knows", async () => {
    const { saves } = serve()
    await show({ routine: plants.id })
    await openBlank("On Mondays at 8:00 AM")
    await page.press("Thursday")
    // The last day cannot be taken away.
    await page.press("Monday")
    await page.press("Thursday")
    await fill("Time", "07:30")
    await fill("Every how many weeks", "2")
    expect(field("Not before").value).toBe("2026-12-24")
    await fill("Not before", "2027-01-07")
    await page.press("Run once when it wakes")
    await page.press("Save")
    expect(saves()).toMatchObject([
      {
        routines: listWith({
          ...plants,
          when: {
            type: "time",
            time: "07:30",
            repeat: { every: "week", days: [4], step: 2 },
            from: "2027-01-07",
            missed: "once",
          },
        }),
      },
    ])
  })

  test("a number out of range is said, and changes nothing", async () => {
    serve()
    await show({ routine: rentNote.id })
    await openBlank("On the 1st of every month at 9:00 AM")
    await fill("Day of the month", "32")
    expect(page.text()).toContain("From 1 to 31")
    expect(sentence()).toContain("On the 1st of every month")
    await fill("Day of the month", "31")
    expect(sentence()).toContain("On the last day of every month")
  })

  test.each([
    ["a number of runs says which bills count", { type: "runs", runs: 3 }, 1],
    ["a date takes any", { type: "date", date: "2027-06-30" }, 0],
  ] as const)(
    "a bill routine that ends after %s",
    async (_what, ends, said) => {
      const bill: GateRoutine = {
        ...plants,
        id: "bill",
        when: { type: "bill", daysBefore: 3, time: "09:00" },
        ends,
      }
      serve(routinesView([bill]))
      await show({ routine: bill.id })
      expect(
        page.text().split("Only bills from senders you have written to").length
      ).toBe(said + 1)
    }
  )

  test("another kind of start and back again is as it was", async () => {
    serve()
    await show({ routine: rentNote.id })
    await openBlank("On the 1st of every month at 9:00 AM")
    await page.press("Before a bill")
    expect(sentence()).toMatch(/^3 days before a bill is due, at 9:00 AM/)
    await fill("Days before", "0")
    expect(sentence()).toMatch(/^On the day a bill is due/)
    expect(page.find("Save")).not.toEqual([])
    await page.press("Weekly")
    expect(sentence()).toMatch(/^On weekdays at 9:00 AM/)
    await page.press("Monthly")
    expect(page.find("Save")).toEqual([])
  })

  test("mail starts one once it says whose", async () => {
    const { saves } = serve()
    await show({ routine: plants.id })
    await openBlank("On Mondays at 8:00 AM")
    await page.press("When mail arrives")
    expect(sentence()).toMatch(/^When mail from someone arrives/)
    expect(isOff("Save")).toBe(true)
    expect(isOff("Try it once")).toBe(true)
    await page.press("Anyone’s answer to me")
    expect(isOff("Save")).toBe(false)
    await page.press("From these people")
    await fill("Name", "Rowan Hill")
    await fill("Their addresses or domains", "gmail.com")
    expect(page.alert()).toBe(
      "Anyone can have an address at gmail.com, so name the whole address."
    )
    await fill(
      "Their addresses or domains",
      "rowan@hill.example,\nhill.example"
    )
    await page.press("Save")
    expect(saves()).toMatchObject([
      {
        routines: listWith({
          ...plants,
          when: {
            type: "mail",
            answers: false,
            people: {
              name: "Rowan Hill",
              match: ["rowan@hill.example", "hill.example"],
            },
          },
        }),
      },
    ])
  })

  test("an email's every part can be written, with a date put in where the caret is", async () => {
    const { saves } = serve()
    await show({ routine: rentNote.id })
    await openBlank("prepare an email to rowan@hill.example")
    await fill("To", "rowan@hill.example, office@hill.example")
    await page.press("Copy someone in")
    await fill("Copy to", "ada@home.example")
    await fill("Subject", "Rent, sent ")
    const subject = field("Subject")
    act(() => {
      subject.focus()
      subject.setSelectionRange(5, 5)
    })
    await page.press("Day it runs")
    expect(field("Subject").value).toBe("Rent,{date} sent ")
    expect(document.activeElement).toBe(field("Subject"))
    await fill("Text", "On its way.")
    await page.press("Save")
    expect(saves()).toMatchObject([
      {
        routines: listWith({
          ...rentNote,
          steps: [
            {
              do: "email",
              account: "gmail",
              to: ["rowan@hill.example", "office@hill.example"],
              cc: ["ada@home.example"],
              subject: "Rent,{date} sent ",
              body: "On its way.",
            },
          ],
        }),
      },
    ])
  })

  test("no copies left is none, not an empty list the gate would keep", async () => {
    const { saves } = serve(routinesView([everything]), {
      "/api/gate/connector-settings": twoAccounts,
    })
    await show({ routine: everything.id })
    await openBlank("prepare an email to rowan@hill.example and 2 more")
    await fill("Copy to", "")
    await openBlank("add the to-do “Answer Rowan”")
    await fill("Notes", "")
    await fill("Due after how many days", "")
    await openBlank("until mail from Hill Office arrives")
    await page.press("I stop it")
    await page.press("Save")
    const [first, second, ...rest] = everything.steps
    const step = <T extends object>(value: T | undefined, ...out: string[]) =>
      Object.fromEntries(
        Object.entries(value ?? {}).filter(([name]) => !out.includes(name))
      )
    expect(saves()).toEqual([
      {
        routines: [
          {
            ...step(everything, "ends"),
            steps: [
              step(first, "cc"),
              step(second, "notes", "dueInDays"),
              ...rest,
            ],
          },
        ],
        replaces: routinesHash([everything]),
      },
    ])
  })

  test("steps are added, moved and taken out", async () => {
    serve()
    await show({ routine: plants.id })
    await openBlank("add the to-do “Water the plants”")
    expect(page.find("Remove this step")).toEqual([])
    await page.press("Add a step")
    await page.press("Look something up")
    await fill("Question", "Is it going to rain?")
    expect(sentence()).toContain(
      "add the to-do “Water the plants” and look up “Is it going to rain?”"
    )
    await page.press("Do it earlier")
    expect(sentence()).toContain(
      "look up “Is it going to rain?” and add the to-do “Water the plants”"
    )
    await page.press("Write something")
    expect(isOff("Save")).toBe(true)
    // A kind picked again has what it had.
    await page.press("Look something up")
    expect(field("Question").value).toBe("Is it going to rain?")
    await page.press("Do it later")
    await page.press("Remove this step")
    expect(page.find("Save")).toEqual([])
  })

  test("only one routine makes the brief, and the card says so", async () => {
    serve()
    await show({ routine: plants.id })
    await openBlank("add the to-do “Water the plants”")
    await page.press("Morning brief")
    expect(page.alert()).toBe("Two routines make the brief.")
    expect(isOff("Save")).toBe(true)
  })

  test("it can end on a date or after some runs", async () => {
    const { saves } = serve()
    await show({ routine: plants.id })
    await openBlank("until I stop it")
    await page.press("A date")
    await fill("Last day", "2027-03-01")
    expect(sentence()).toContain("until March 1, 2027")
    await page.press("A number of times")
    await fill("Times", "4")
    await page.press("Save")
    expect(saves()).toMatchObject([
      { routines: listWith({ ...plants, ends: { type: "runs", runs: 4 } }) },
    ])
  })

  test("a number of times counts from now on once it has run, and says so", async () => {
    let view = routinesView()
    serve(undefined, { "/api/gate/routines": () => view })
    const ends = async (from: string) => {
      await openBlank(from)
      await page.press("A number of times")
    }
    await show({ routine: rentNote.id })
    await ends("until I stop it")
    expect(sentence()).toMatch(/, 12 more times\.$/)
    await fill("Times", "1")
    expect(sentence()).toMatch(/, once more\.$/)
    // Only the runs since then count, so one is still to come though it ran three times.
    expect(page.find("Jan 1, Next")).toHaveLength(1)
    expect(page.find("Feb 1")).toEqual([])
    await page.press("Discard")
    // Some of these are used up, so it says the number the owner chose.
    view = routinesView([{ ...rentNote, ends: { type: "runs", runs: 12 } }])
    await page.comeBack()
    expect(sentence()).toMatch(/, 12 times\.$/)
    // This one has not run yet.
    await page.show(<RoutineDraft draft={{ routine: rentNote }} />)
    await ends("until I stop it")
    expect(sentence()).toMatch(/, 12 times\.$/)
  })

  test("another time on a day it already ran is for the days after", async () => {
    const [, , core] = routineRuns.routines
    const today = "2026-12-24"
    const daily: GateRoutine = {
      ...plants,
      when: {
        type: "time",
        time: "08:00",
        repeat: { every: "week", days: [1, 2, 3, 4, 5, 6, 7], step: 1 },
        missed: "skip",
      },
    }
    serve(routinesView([daily]), {
      "/api/core/routines": {
        timezone: "America/New_York",
        routines: [
          {
            ...core,
            next: "2026-12-25T13:00:00.000Z",
            history: [
              {
                slot: today,
                at: `${today}T13:00:04.000Z`,
                state: "done",
                steps: [],
              },
            ],
          },
        ],
      },
    })
    await show({ routine: daily.id })
    expect(page.find("Dec 25, Next")).toHaveLength(1)
    await openBlank("Every day at 8:00 AM")
    await fill("Time", "18:00")
    expect(sentence()).toContain("Every day at 6:00 PM")
    expect(page.find("Dec 24, Next")).toEqual([])
    expect(page.find("Dec 25, Next")).toHaveLength(1)
  })

  test("Discard brings back what is in force", async () => {
    const { saves } = serve()
    await show({ routine: rentNote.id })
    await openBlank("alert me")
    await page.press("Show it quietly")
    await page.press("Discard")
    expect(sentence()).toContain("alert me")
    expect(saves()).toEqual([])
  })

  test("what is not saved is still there after looking at another one", async () => {
    serve()
    await show({ routine: rentNote.id })
    await openBlank("alert me")
    await page.press("Show it quietly")
    await page.press("All routines")
    expect(page.rows("Routines")[1]).toContain("Not saved")
    await page.press("Water the plants")
    await page.press("All routines")
    await page.press("Note to the landlord")
    expect(sentence()).toContain("show it quietly")
  })
})

describe("the focus stays where the owner is", () => {
  test("when a press takes its own button away", async () => {
    serve()
    await show({ routine: rentNote.id })
    await page.press("All 3 past runs")
    expect(document.activeElement).toBe(page.get("Oct 1, Sent"))
    await openBlank("prepare an email to rowan@hill.example")
    await page.press("Copy someone in")
    expect(document.activeElement).toBe(field("Copy to"))
    await openBlank("alert me")
    await page.press("Show it quietly")
    await page.press("Discard")
    expect(said()).toBe("Your changes are discarded.")
  })

  test("when a sentence gives way to its routine", async () => {
    serve()
    await show()
    await page.press("New routine")
    await page.press("Fill in the blanks myself")
    expect(document.activeElement?.contains(page.get("Turn on"))).toBe(true)
    expect(document.activeElement).not.toBe(document.body)
  })
})

describe("saving", () => {
  /** A gate whose list the test can change between two reads, as another device does. */
  function shared() {
    let view = routinesView()
    const saves: unknown[] = []
    serve(undefined, {
      "/api/gate/routines": () => view,
      "/api/gate/routines/save": ({ body }: Asked) => {
        const { routines, replaces } = body as {
          routines: GateRoutine[]
          replaces: string
        }
        saves.push(routines)
        if (replaces !== view.hash)
          return Response.json(
            { code: "stale", message: "your routines changed" },
            { status: 409 }
          )
        view = routinesView(routines)
        return view
      },
    })
    return {
      saves,
      inForce: () => view.routines.map(({ routine }) => routine),
      elsewhere: (
        routines: readonly GateRoutine[],
        over?: Partial<GateRoutinesView>
      ) => {
        view = routinesView(routines, over)
      },
    }
  }
  const CHANGED =
    "Your routines changed somewhere else, so this was not saved. What you wrote is still here. Look at it and try again."
  const quietly = async () => {
    await openBlank("alert me")
    await page.press("Show it quietly")
  }
  const rename = async (name: string) => {
    await page.press("Rename, pause or delete")
    await page.press("Rename")
    await fill("Name", name)
    await page.press("Done")
  }

  test("over a list changed elsewhere keeps what changed there, with one tap", async () => {
    const { inForce, elsewhere } = shared()
    await show({ routine: rentNote.id })
    await quietly()
    const others = [{ ...plants, on: false }, roundUp]
    elsewhere([{ ...rentNote, name: "Rent", on: false }, ...others])
    await page.press("Save")
    await waitUntil(() => said() === "Saved.", "it was not saved")
    expect(inForce()).toEqual([
      { ...rentNote, name: "Rent", on: false, alert: false },
      ...others,
    ])
  })

  test("what changed elsewhere stands in the sentence beside what the owner wrote", async () => {
    const { saves, elsewhere } = shared()
    await show({ routine: rentNote.id })
    await quietly()
    const ends = { type: "date", date: "2027-12-31" } as const
    elsewhere([{ ...rentNote, ends }])
    await page.comeBack()
    expect(sentence()).toMatch(
      /then show it quietly, until December 31, 2027\.$/
    )
    await page.press("Save")
    expect(saves).toEqual([[{ ...rentNote, ends, alert: false }]])
  })

  test.each([
    ["read before the tap", true],
    ["met by the tap", false],
  ])(
    "a part that changed on both sides, %s, is said and takes a second one",
    async (_, read) => {
      const { inForce, elsewhere } = shared()
      await show({ routine: rentNote.id })
      await rename("Rent for Rowan")
      await quietly()
      const theirs = { ...rentNote, name: "Landlord", on: false }
      elsewhere([theirs, plants])
      if (read) await page.comeBack()
      await page.press("Save")
      await waitUntil(() => page.alert() !== null, "nothing was said")
      expect(page.alert()).toBe(CHANGED)
      expect(inForce()).toEqual([theirs, plants])
      expect(page.title()).toBe("Rent for Rowan")
      expect(sentence()).toContain("show it quietly")
      await page.press("Save")
      expect(inForce()).toEqual([
        { ...theirs, name: "Rent for Rowan", alert: false },
        plants,
      ])
    }
  )

  test("a list that came between and cannot be read is not replaced by itself", async () => {
    const { saves, elsewhere } = shared()
    await show({ routine: rentNote.id })
    await quietly()
    elsewhere([BRIEF_ROUTINE], { verified: false })
    await page.press("Save")
    await waitUntil(() => page.alert() !== null, "nothing was said")
    expect(saves).toHaveLength(1)
    expect(page.text()).toContain("eido could not read your saved routines")
    expect(page.text()).toContain(CHANGED)
    expect(page.text()).not.toContain("somewhere else. Turn it on")
  })

  test("pause, resume and delete leave what changed elsewhere", async () => {
    const { inForce, elsewhere } = shared()
    await show({ routine: rentNote.id })
    const theirs = { ...rentNote, name: "Rent", alert: false }
    elsewhere([theirs, plants])
    await page.press("Rename, pause or delete")
    await page.press("Pause")
    await waitUntil(() => said() === "It is paused.", "it was not paused")
    expect(inForce()).toEqual([{ ...theirs, on: false }, plants])
    const later = { ...theirs, name: "Rent note", on: false }
    elsewhere([later, plants])
    await page.press("Resume")
    await waitUntil(() => said() === "It goes on.", "it did not go on")
    expect(inForce()).toEqual([{ ...later, on: true }, plants])
    elsewhere([
      { ...later, on: true },
      { ...plants, alert: true },
    ])
    await page.press("Rename, pause or delete")
    await page.press("Delete")
    await page.press("Delete")
    await waitUntil(() => page.rows("Routines").length === 1, "it is there")
    expect(inForce()).toEqual([{ ...plants, alert: true }])
  })

  test("a save that may have let go of what waited says that work changed", async () => {
    serve()
    const told = vi.fn()
    function Elsewhere() {
      useWorkChanged(told)
      return null
    }
    await page.show(
      <>
        <RoutinesThing params={{ routine: rentNote.id }} size="card" />
        <Elsewhere />
      </>
    )
    await page.press("Rename, pause or delete")
    await page.press("Pause")
    await waitUntil(() => told.mock.calls.length === 1, "nobody was told")
  })

  test("one that changed elsewhere is deleted only once the owner has seen it as it is", async () => {
    const { inForce, elsewhere } = shared()
    await show({ routine: rentNote.id })
    const theirs = { ...rentNote, name: "Rent" }
    elsewhere([theirs, plants])
    await page.press("Rename, pause or delete")
    await page.press("Delete")
    await page.press("Delete")
    await waitUntil(() => page.alert() !== undefined, "nothing was said")
    expect(inForce()).toEqual([theirs, plants])
    expect(page.text()).toContain("Rent")
    await page.press("Delete")
    await waitUntil(() => page.rows("Routines").length === 1, "it is there")
    expect(inForce()).toEqual([plants])
  })

  test("a routine deleted elsewhere while it was changed comes back only when turned on", async () => {
    const { saves, inForce, elsewhere } = shared()
    await show({ routine: rentNote.id })
    await quietly()
    elsewhere([plants])
    await page.press("Save")
    await waitUntil(() => page.find("Turn on").length > 0, "it was lost")
    expect(page.alert()).toBe(
      "Not saved, because this routine was deleted somewhere else."
    )
    expect(page.text()).toContain("Turn it on to have it back.")
    expect(sentence()).toContain("show it quietly")
    expect(saves).toHaveLength(1)
    await page.press("Turn on")
    expect(inForce()).toEqual([plants, { ...rentNote, alert: false }])
  })

  test("one deleted elsewhere is not there to be paused, and says so", async () => {
    const { inForce, elsewhere } = shared()
    await show({ routine: rentNote.id })
    elsewhere([plants])
    await page.press("Rename, pause or delete")
    await page.press("Pause")
    await waitUntil(() => page.rows("Routines").length === 1, "it is there")
    expect(said()).toBe(
      "Not saved, because this routine was deleted somewhere else."
    )
    expect(page.text()).not.toContain("no longer here")
    expect(inForce()).toEqual([plants])
  })

  test("one deleted elsewhere while it was looked at leads back to the list", async () => {
    const { elsewhere } = shared()
    await show({ routine: rentNote.id })
    elsewhere([plants])
    await page.comeBack()
    expect(page.text()).toContain("That routine is no longer here.")
    expect(page.rows("Routines")).toHaveLength(1)
    // It is not opened again by itself when it is back.
    elsewhere([plants, rentNote])
    await page.comeBack()
    expect(page.rows("Routines")).toHaveLength(2)
  })

  test("what the gate finds wrong stands beside the button", async () => {
    serve(undefined, {
      "/api/gate/routines/save": () =>
        Response.json(
          {
            code: "invalid_request",
            message: "Note to the landlord: an address is there twice",
          },
          { status: 400 }
        ),
    })
    await show({ routine: rentNote.id })
    await openBlank("alert me")
    await page.press("Show it quietly")
    await page.press("Save")
    expect(said()).toBe(
      "Not saved: Note to the landlord: an address is there twice."
    )
    expect(isOff("Save")).toBe(false)
  })

  test("a session that ended offers the way back", async () => {
    serve(undefined, {
      "/api/gate/routines/save": () => new Response(null, { status: 401 }),
    })
    await show({ routine: rentNote.id })
    await page.press("Rename, pause or delete")
    await page.press("Pause")
    expect(page.alert()).toBe("Your session ended. Nothing changed.")
    expect(page.href("Sign in")).toContain("/unlock")
  })

  test("with no answer at all, Check says what came of it", async () => {
    let up = true
    const view = routinesView()
    serve(undefined, {
      "/api/gate/routines": () =>
        up ? view : new Response(null, { status: 502 }),
      "/api/gate/routines/save": () => {
        up = false
        return { nothing: "that is a list" }
      },
    })
    await show({ routine: rentNote.id })
    await page.press("Rename, pause or delete")
    await page.press("Pause")
    expect(page.alert()).toBe(
      "No answer from your Mac. This may or may not be saved."
    )
    up = true
    await page.press("Check")
    expect(page.alert()).toBe(
      "No answer from your Mac. Nothing changed. Try again."
    )
  })
})

describe("pausing and deleting", () => {
  test("pause and resume each save only that", async () => {
    const { saves } = serve()
    await show({ routine: rentNote.id })
    await page.press("Rename, pause or delete")
    expect(page.get("Pause").dataset["strength"]).toBe("tap")
    await page.press("Pause")
    expect(said()).toBe("It is paused.")
    expect(page.text()).toContain("Paused")
    await page.press("Resume")
    expect(saves()).toEqual([
      { routines: listWith({ ...rentNote, on: false }), replaces: HASH },
      {
        routines: ALL,
        replaces: routinesHash(listWith({ ...rentNote, on: false })),
      },
    ])
  })

  test("pausing leaves what is not saved yet", async () => {
    const { saves } = serve()
    await show({ routine: rentNote.id })
    await openBlank("alert me")
    await page.press("Show it quietly")
    await page.press("Rename, pause or delete")
    await page.press("Pause")
    expect(saves()).toMatchObject([
      { routines: listWith({ ...rentNote, on: false }) },
    ])
    expect(sentence()).toContain("show it quietly")
    await page.press("Save")
    expect(saves()[1]).toMatchObject({
      routines: listWith({ ...rentNote, on: false, alert: false }),
    })
  })

  test("delete asks once more, and takes only that one out", async () => {
    const { saves } = serve()
    await show({ routine: rentNote.id })
    await page.press("Rename, pause or delete")
    await page.press("Delete")
    expect(saves()).toEqual([])
    expect(said()).toBe("Delete this routine? What it has waiting is let go.")
    await page.press("Keep it")
    expect(saves()).toEqual([])
    await page.press("Rename, pause or delete")
    await page.press("Delete")
    await page.press("Delete")
    expect(saves()).toEqual([
      { routines: [BRIEF_ROUTINE, plants, roundUp], replaces: HASH },
    ])
    expect(said()).toBe("Note to the landlord is deleted.")
    expect(page.rows("Routines")).toHaveLength(3)
  })
})

describe("trying one", () => {
  test("says step by step what would happen, and saves nothing", async () => {
    const { sent, saves } = serve(undefined, {
      "/api/core/routines/try": {
        steps: [
          { do: "ask", outcome: "nothing" },
          {
            do: "todo",
            outcome: "runs",
            intent: { kind: "things.add_todo", args: { title: "Plan it" } },
          },
        ],
      },
    })
    await show({ routine: roundUp.id })
    await page.press("Try it once")
    expect(said()).toBe("Tried, and nothing was sent.")
    const result = page
      .el()
      .querySelector('[aria-label="What the try came to"]')?.textContent
    expect(result).toContain("It found nothing.")
    expect(result).toContain(
      "It would do this by itself, as your rules let it."
    )
    expect(result).toContain("Plan it")
    expect(sent("/api/core/routines/try")).toEqual([{ routine: roundUp }])
    expect(saves()).toEqual([])
  })

  test("shows the email the gate would hold, which waits for the passkey", async () => {
    serve(undefined, {
      "/api/core/routines/try": {
        steps: [
          {
            do: "email",
            outcome: "waits",
            confirm: "passkey",
            intent: {
              kind: "email.send",
              connector: "gmail",
              from: "ada@home.example",
              args: {
                to: ["rowan@hill.example"],
                subject: "Rent for January 2027",
                body: "Hello Rowan",
              },
            },
          },
        ],
      },
    })
    await show({ routine: rentNote.id })
    await page.press("Try it once")
    expect(page.text()).toContain("It would wait for your passkey.")
    expect(page.text()).toContain("ada@home.example (Gmail)")
    // It stands there once.
    expect(page.el().querySelector("figure")).toBeNull()
    // A change makes the try one of something else.
    await openBlank("alert me")
    await page.press("Show it quietly")
    expect(page.text()).not.toContain("Tried, and nothing was sent.")
  })

  test("the rest of what a step can come to", async () => {
    serve(routinesView([everything]), {
      "/api/gate/connector-settings": twoAccounts,
      "/api/core/routines/try": {
        steps: [
          { do: "email", outcome: "not_run", why: "account" },
          { do: "todo", outcome: "waits", confirm: "tap" },
          { do: "write", outcome: "nothing" },
          { do: "ask", outcome: "done", answer: "About the gutters." },
        ],
      },
    })
    await show({ routine: everything.id })
    await page.press("Try it once")
    for (const words of [
      "There is no account it can send from.",
      "It would wait for your tap.",
      "It wrote nothing.",
      "About the gutters.",
    ])
      expect(page.text()).toContain(words)
  })

  test("the brief would be on My day", async () => {
    serve(undefined, {
      "/api/core/routines/try": { steps: [{ do: "brief", outcome: "done" }] },
    })
    await show({ routine: BRIEF_ROUTINE.id })
    await page.press("Try it once")
    expect(page.text()).toContain("It would be ready on My day.")
  })

  test.each([
    [503, "The model on your Mac is not ready. Nothing was sent."],
    [500, "It could not be tried now. Nothing was sent."],
    [401, "Your session ended. Nothing was sent."],
  ])("a %i says that nothing was sent", async (status, message) => {
    serve(undefined, {
      "/api/core/routines/try": () => new Response(null, { status }),
    })
    await show({ routine: rentNote.id })
    await page.press("Try it once")
    expect(said()).toBe(message)
  })
})

describe("who a routine is about", () => {
  /** The quiet lines under the sentence. */
  const who = () =>
    [...page.el().querySelectorAll("[data-listened]")].map(
      ({ textContent }) => textContent
    )
  const mailFrom = (name: string, match: string[]): GateRoutine => ({
    ...plants,
    when: { type: "mail", answers: false, people: { name, match } },
  })

  test("each name says which addresses it stands for, with nothing opened", async () => {
    serve(routinesView([everything]))
    await show({ routine: everything.id })
    expect(who()).toEqual([
      "Rowan Hill is rowan@hill.example or anyone at hill.example.",
      "Hill Office is office@hill.example.",
    ])
  })

  test("so does one that Claude suggests, however many there are", async () => {
    const many = Array.from(
      { length: 20 },
      (_, n) => `r${String(n)}@hill.example`
    )
    serve(
      routinesView([], {
        suggested: [
          { ...suggestedRoutine, routine: mailFrom("Rowan Hill", many) },
        ],
      })
    )
    await show({ suggested: suggestedRoutine.id })
    const [line] = who()
    for (const address of many) expect(line).toContain(address)
  })

  test("a name that is the address, or stands for nothing that can match, adds no line", async () => {
    serve(
      routinesView([
        mailFrom("rowan@hill.example", ["rowan@hill.example"]),
        { ...mailFrom("Rowan", ["Rowan", "555 0100"]), id: "other" },
      ])
    )
    await show({ routine: plants.id })
    expect(who()).toEqual([])
    await show({ routine: "other" })
    expect(who()).toEqual([])
    expect(page.text()).toContain("Rowan is no mail address or domain")
  })

  test("the same people at the start and the end are said once", async () => {
    const routine = mailFrom("Rowan Hill", ["rowan@hill.example"])
    const people = { name: "Rowan Hill", match: ["Rowan@Hill.example"] }
    serve(routinesView([{ ...routine, ends: { type: "mail", people } }]))
    await show({ routine: routine.id })
    expect(who()).toEqual(["Rowan Hill is rowan@hill.example."])
  })

  test("an email shows everyone it goes to, also after a try that did not get to it", async () => {
    const to = Array.from(
      { length: 10 },
      (_, n) => `r${String(n)}@hill.example`
    )
    const cc = ["ada@home.example", "office@hill.example"]
    const [email] = rentNote.steps
    if (email?.do !== "email") throw new Error("the rent note is an email")
    serve(routinesView([{ ...rentNote, steps: [{ ...email, to, cc }] }]), {
      "/api/core/routines/try": {
        steps: [{ do: "email", outcome: "not_run", why: "account" }],
      },
    })
    await show({ routine: rentNote.id })
    const lines = () =>
      [...page.el().querySelectorAll("figure dd")]
        .map(({ textContent }) => textContent)
        .slice(0, 2)
    expect(lines()).toEqual([to.join(", "), cc.join(", ")])
    await page.press("Try it once")
    expect(page.text()).toContain("There is no account it can send from.")
    expect(lines()).toEqual([to.join(", "), cc.join(", ")])
  })
})

describe("a suggestion", () => {
  const view = routinesView([rentNote], { suggested: [suggestedRoutine] })

  test("turned on goes into the list under the id the gate knows it by", async () => {
    const { saves } = serve(view)
    await show()
    await page.press("Reply to the surveyor")
    expect(page.title()).toBe("Suggested by Claude")
    expect(page.text()).toContain(
      "Claude suggested this on December 24, 2026 at 10:20 AM. It does nothing until you turn it on."
    )
    await openBlank("show it quietly")
    await page.press("Alert me")
    await page.press("Turn on")
    expect(saves()).toEqual([
      {
        routines: [rentNote, { ...suggestedRoutine.routine, alert: true }],
        replaces: view.hash,
      },
    ])
    expect(page.title()).toBe("Reply to the surveyor")
    expect(said()).toBe("Reply to the surveyor is on.")
  })

  test("names for the owner whom Claude knew only by a stand-in", async () => {
    const filledIn =
      'Claude knows this person only by a stand-in. eido filled in "Rowan Hill", rowan@hill.example. Check that it is the right person.'
    serve(
      routinesView([rentNote], {
        suggested: [{ ...suggestedRoutine, filledIn }],
      })
    )
    await show({ suggested: suggestedRoutine.id })
    expect(page.text()).toContain(filledIn)
  })

  test("turned on elsewhere is that routine, with what the owner wrote here", async () => {
    let view = routinesView([plants], { suggested: [suggestedRoutine] })
    const { saves } = serve(undefined, { "/api/gate/routines": () => view })
    await show({ suggested: suggestedRoutine.id })
    await openBlank("show it quietly")
    await page.press("Alert me")
    const theirs = { ...suggestedRoutine.routine, name: "Surveyor" }
    view = routinesView([plants, theirs])
    await page.comeBack()
    expect(page.title()).toBe("Surveyor")
    await page.press("Save")
    expect(saves()).toMatchObject([
      { routines: [plants, { ...theirs, alert: true }] },
    ])
  })

  test("turned down is gone, and the list stays", async () => {
    const { sent, saves } = serve(view, {
      "/api/gate/routines/suggestions/decline": routinesView([rentNote]),
    })
    await show({ suggested: suggestedRoutine.id })
    await page.press("Turn down")
    expect(sent("/api/gate/routines/suggestions/decline")).toEqual([
      { id: suggestedRoutine.id },
    ])
    expect(said()).toBe("Turned down.")
    expect(saves()).toEqual([])
  })

  test("an answer that was not recorded says so, and it stays", async () => {
    serve(view)
    await show({ suggested: suggestedRoutine.id })
    await page.press("Turn down")
    expect(page.alert()).toBe("That was not saved. Try again.")
    expect(isOff("Turn down")).toBe(false)
  })
})

describe("a new routine", () => {
  const WORDS =
    "On the 1st of every month, email Rowan that the rent goes out on the 5th"
  const asEmail = (over: object): GateRoutine => {
    const [step] = rentNote.steps
    return {
      ...rentNote,
      steps: [{ ...step, ...over } as GateRoutine["steps"][number]],
    }
  }

  test("a sentence becomes one, which is on once what it left out is filled in", async () => {
    const { sent, saves } = serve(routinesView([plants]), {
      "/api/core/routines/draft": {
        routine: asEmail({ to: ["Rowan"], account: "mail" }),
        needs: [
          { what: "to", step: 0 },
          { what: "account", step: 0 },
          { what: "when" },
        ],
      },
    })
    await show()
    await page.press("New routine")
    expect(isOff("Write it")).toBe(true)
    await fill("What should eido do, and when?", WORDS)
    await page.submit()
    expect(sent("/api/core/routines/draft")).toEqual([{ text: WORDS }])
    expect(isOff("Turn on")).toBe(true)
    expect(page.text()).toContain("Still to do:")
    // Looking at the day is enough when it is right.
    await page.press("Check when it runs")
    await page.press("Done")
    await page.press("Rowan is no mail address")
    await fill("To", "rowan@hill.example")
    await page.press("Turn on")
    const [body] = saves() as { routines: GateRoutine[]; replaces: string }[]
    const [first, made] = body?.routines ?? []
    expect(first).toEqual(plants)
    // The one account there is was filled in, and the id is made of the name.
    expect(made).toEqual({ ...rentNote, id: made?.id })
    expect(made?.id).toMatch(/^note-to-the-landlord-[0-9a-f]{8}$/)
    expect(said()).toBe("Note to the landlord is on.")
    expect(page.title()).toBe("Note to the landlord")
  })

  test("two accounts are a question", async () => {
    serve(routinesView([]), {
      "/api/gate/connector-settings": twoAccounts,
      "/api/core/routines/draft": {
        routine: rentNote,
        needs: [{ what: "account", step: 0 }],
      },
    })
    await show()
    await page.press("New routine")
    await fill("What should eido do, and when?", WORDS)
    await page.submit()
    await page.press("Choose the account it goes from")
    await page.press("ada@proton.example (Proton Mail)")
    expect(isOff("Turn on")).toBe(false)
  })

  test("without the model, the blanks are filled in by hand", async () => {
    const { saves } = serve(routinesView([]), {
      "/api/core/routines/draft": () => new Response(null, { status: 503 }),
    })
    await show()
    expect(page.text()).toContain("No routines yet.")
    await page.press("New routine")
    await fill("What should eido do, and when?", WORDS)
    await page.submit()
    expect(page.alert()).toBe(
      "The model on your Mac is not ready. Try again, or fill in the blanks yourself."
    )
    await page.press("Fill in the blanks myself")
    await page.press("Give it a name")
    await fill("Name", "Bins")
    await page.press("Say what the to-do is")
    await fill("To-do", "Put the bins out")
    await page.press("Turn on")
    expect(saves()).toMatchObject([
      {
        routines: [
          { name: "Bins", steps: [{ do: "todo", title: "Put the bins out" }] },
        ],
      },
    ])
  })

  test("a sentence that says nothing to repeat is told so, and Discard starts over", async () => {
    serve(undefined, { "/api/core/routines/draft": {} })
    await show()
    await page.press("New routine")
    await fill("What should eido do, and when?", "Hello")
    await page.submit()
    expect(page.alert()).toMatch(/^That does not say what to do and when/)
    await page.press("Fill in the blanks myself")
    await page.press("Discard")
    expect(field("What should eido do, and when?").value).toBe("")
  })

  test("with no account that can send, the way to one is there", async () => {
    serve(undefined, { "/api/gate/connector-settings": { connectors: [] } })
    await show({ routine: rentNote.id })
    await openBlank("prepare an email to rowan@hill.example")
    expect(page.text()).toContain("No account can send email now.")
    await page.press("Open connections")
    expect(page.open).toHaveBeenCalledWith("connections", undefined, {
      full: false,
    })
  })

  test("an account that can no longer send is said, with the one that can", async () => {
    serve(routinesView([everything]))
    await show({ routine: everything.id })
    await openBlank("prepare an email to rowan@hill.example and 2 more")
    expect(page.text()).toContain("The account it went from cannot send now.")
    await page.press("ada@home.example (Gmail)")
    expect(page.text()).not.toContain("cannot send now")
  })
})

describe("a draft in the chat", () => {
  test("is filled in and turned on where it stands, and leads to the routine", async () => {
    const { saves } = serve(routinesView([plants]))
    await page.show(
      <RoutineDraft draft={{ routine: rentNote, needs: [{ what: "ends" }] }} />
    )
    expect(isOff("Turn on")).toBe(true)
    await page.press("Check when it ends")
    await page.press("A number of times")
    await page.press("Turn on")
    const [body] = saves() as { routines: GateRoutine[] }[]
    const id = body?.routines[1]?.id ?? ""
    expect(body?.routines).toEqual([
      plants,
      { ...rentNote, id, ends: { type: "runs", runs: 12 } },
    ])
    expect(said()).toBe("Note to the landlord is on.")
    expect(page.text()).toContain("It runs next on January 1, 2027 at 9:00 AM.")
    await page.press("Open the routine")
    expect(page.open).toHaveBeenCalledWith("routines", { routine: id })
  })

  test("with no routine in the sentence starts from empty blanks", async () => {
    serve()
    await page.show(<RoutineDraft draft={{}} />)
    expect(page.text()).toContain("Fill in the blanks here.")
    expect(isOff("Turn on")).toBe(true)
  })
})
