// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, beforeEach, vi } from "vitest"
import { MemoriesView } from "../components/memories/memories-view"
import { Remembered } from "../components/memories/remembered"
import { rememberedNew, shortEmails, windowSeat } from "./fixtures/memories"
import { fillIn, invalidWords, memoriesCore } from "./memories-core"
import { describeStates } from "./render-states"
import { NETWORK_DOWN, refusal } from "./thing-harness"

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T18:00:00Z") })
})
afterEach(() => {
  vi.useRealTimers()
})

const PENDING = new Promise<Response>(() => {})
type Core = ReturnType<typeof memoriesCore>

/** The card over a core that `arrange` has set up. */
const card =
  (core: () => Core, arrange: (core: Core) => void = () => undefined) =>
  () => {
    arrange(core())
    return <MemoriesView />
  }
const next = (answer: unknown) => (core: Core) => {
  core.next = answer
}
const read = (answer: unknown) => (core: Core) => {
  core.read = answer
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const press = (container: HTMLElement, name: string) => {
  const button = [...container.querySelectorAll<HTMLElement>("button")].find(
    (one) => one.getAttribute("aria-label") === name
  )
  if (button === undefined) throw new Error(`no button ${name}`)
  act(() => button.click())
}
/** Sends new words from the one input. */
const add = async (container: HTMLElement) => {
  act(() => void fillIn("Add something eido should know", "No calls early."))
  act(() => container.querySelector("form")?.requestSubmit())
  await tick()
}
/** Changes the first memory's words. */
const edit = async (container: HTMLElement) => {
  press(container, `Edit: ${shortEmails.text}`)
  await act(tick)
  act(() => void fillIn("Memory", "I like long emails."))
  act(() =>
    container.querySelector<HTMLFormElement>("li form")?.requestSubmit()
  )
  await tick()
}
const remove = async (container: HTMLElement) => {
  press(container, `Delete: ${shortEmails.text}`)
  await tick()
}
const SAID = "p.sr-only[role=status]"

describeStates("Memories", [
  {
    state: "loading",
    render: card(() => memoriesCore(), read(PENDING)),
    role: "status",
    message: "Loading memories…",
  },
  {
    state: "empty",
    render: card(() => memoriesCore([])),
    role: "status",
    message: "Nothing yet. Tell eido in the chat, or add something here.",
  },
  {
    state: "populated",
    render: card(() => memoriesCore()),
    role: "status",
    message: null,
  },
  {
    state: "core unreachable",
    render: card(() => memoriesCore(), read(NETWORK_DOWN)),
    role: "alert",
    message: "Couldn’t load memories.",
  },
  {
    state: "a list core did not make",
    render: card(() => memoriesCore(), read({ memories: "none" })),
    role: "alert",
    message: "Couldn’t load memories.",
  },
  {
    state: "not the owner",
    render: card(() => memoriesCore(), read(refusal("forbidden", 403))),
    role: "status",
    message: "Memories are only for the person eido works for.",
  },
  {
    state: "full",
    render: card(() => memoriesCore([shortEmails, windowSeat], 2)),
    role: "status",
    message: "eido keeps 2 at most. Delete one to make room.",
  },
  {
    state: "full by the time it was sent",
    render: card(() => memoriesCore(), next(refusal("internal", 409))),
    interact: add,
    role: "alert",
    message: "eido keeps 100 at most. Delete one to make room.",
  },
  {
    state: "saving new words",
    render: card(() => memoriesCore(), next(PENDING)),
    interact: add,
    role: "status",
    selector: SAID,
    message: "Saving…",
  },
  {
    state: "saved",
    render: card(() => memoriesCore()),
    interact: add,
    role: "status",
    selector: SAID,
    message: "Saved.",
  },
  {
    state: "said before",
    render: card(() =>
      memoriesCore([{ ...shortEmails, text: "No calls early." }])
    ),
    interact: add,
    role: "status",
    selector: SAID,
    message: "eido knows this already.",
  },
  {
    state: "refused, with core's reason",
    render: card(
      () => memoriesCore(),
      next(invalidWords("Passwords and codes are not kept."))
    ),
    interact: add,
    role: "alert",
    message: "Passwords and codes are not kept.",
  },
  {
    state: "refused, with no reason",
    render: card(() => memoriesCore(), next(refusal("invalid", 422))),
    interact: add,
    role: "alert",
    message: "eido can’t keep these words.",
  },
  {
    state: "new words not saved",
    render: card(() => memoriesCore(), next(NETWORK_DOWN)),
    interact: add,
    role: "alert",
    message: "Not saved. Try again.",
  },
  {
    state: "a change refused, at its own field",
    render: card(
      () => memoriesCore(),
      next(invalidWords("Passwords and codes are not kept."))
    ),
    interact: edit,
    role: "alert",
    selector: "li [role=alert]",
    message: "Passwords and codes are not kept.",
  },
  {
    state: "deleted",
    render: card(() => memoriesCore()),
    interact: remove,
    role: "status",
    selector: SAID,
    message: "Deleted.",
  },
  {
    state: "deleted somewhere else first",
    render: card(() => memoriesCore(), next(refusal("not_found", 404))),
    interact: remove,
    role: "status",
    selector: SAID,
    message: "Already deleted.",
  },
  {
    state: "not deleted",
    render: card(() => memoriesCore(), next(refusal("internal", 500))),
    interact: remove,
    role: "alert",
    message: "Not deleted. Try again.",
  },
])

/** Under an answer, after Undo was pressed. */
const undoing = (answer?: unknown) => () => {
  next(answer)(memoriesCore())
  return <Remembered items={[rememberedNew]} />
}
const undo = async (container: HTMLElement) => {
  press(container, `Undo: ${rememberedNew.text}`)
  await tick()
}

describeStates("Remembered, under an answer", [
  {
    state: "undoing",
    render: undoing(PENDING),
    interact: undo,
    role: "status",
    message: "Undoing…",
  },
  {
    state: "undone",
    render: undoing(),
    interact: undo,
    role: "status",
    message: "Undone",
  },
  {
    state: "not undone",
    render: undoing(refusal("internal", 500)),
    interact: undo,
    role: "alert",
    message: "Could not undo. Try again.",
  },
])
