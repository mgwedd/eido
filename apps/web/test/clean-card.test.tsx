// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import CleanCard from "../components/clean/clean-card"
import { cleanStub, type CleanStub } from "./clean-stub"
import { describeStates } from "./render-states"
import { waitUntil, WAITING_TEST_TIMEOUT_MS } from "./wait-until"

const TEXT =
  "Ask Dana Whitlock about northwind. They want $1,850 by Friday. The password is Maple7Lantern ok"
const DONE = {
  names: [{ type: "Company" as const, value: "northwind" }],
  complete: true,
}

let container: HTMLElement
let root: Root
let stub: CleanStub
let copied: string[]

beforeEach(async () => {
  stub = cleanStub(DONE)
  copied = []
  vi.stubGlobal("fetch", stub.fetch)
  vi.stubGlobal("ClipboardItem", undefined)
  vi.spyOn(navigator.clipboard, "writeText").mockImplementation((text) => {
    copied.push(text)
    return Promise.resolve()
  })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(<CleanCard />)
    await Promise.resolve()
  })
})
afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const all = <T extends Element>(selector: string, kind: new () => T): T[] =>
  [...container.querySelectorAll(selector)].filter(
    (one): one is T => one instanceof kind
  )
const button = (name: string) => {
  const found = all("button, [role=tab]", HTMLElement).find(
    (one) =>
      one.getAttribute("aria-label") === name || one.textContent.trim() === name
  )
  if (found === undefined) throw new Error(`no button ${name}`)
  return found
}
const press = (name: string) =>
  act(async () => {
    button(name).click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
const field = (name: string) => {
  const found = container.querySelector(`[aria-label="${name}"]`)
  if (
    found instanceof HTMLTextAreaElement ||
    found instanceof HTMLInputElement ||
    found instanceof HTMLSelectElement
  )
    return found
  throw new Error(`no field ${name}`)
}
const type = (name: string, value: string) =>
  act(async () => {
    const element = field(name)
    const prototype: unknown = Object.getPrototypeOf(element)
    Reflect.set(Object(prototype), "value", value, element)
    element.dispatchEvent(
      new Event(element instanceof HTMLSelectElement ? "change" : "input", {
        bubbles: true,
      })
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
const says = (words: string) => container.textContent.includes(words)
const alerts = () =>
  all('[role="alert"]', HTMLElement).map((one) => one.textContent)
const until = (words: string) =>
  waitUntil(() => says(words), `never said ${words}`)
const hidden = () =>
  all('[aria-label="Hidden"] li', HTMLElement).map((one) => one.textContent)
const slider = () => {
  const input = container.querySelector('input[type="range"]')
  if (!(input instanceof HTMLInputElement)) throw new Error("no slider")
  return input
}
const arrow = (key: string) =>
  act(async () => {
    slider().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

async function start(text = TEXT) {
  await type("Text to clean", text)
  await press("Find the details")
  await until("Copy clean text")
}

describe("a private text on the page", () => {
  test(
    "is gone when the page is left, so Back never shows it again",
    async () => {
      await start()
      await press("Bring back")
      await type("Answer", "[Person WXV1] agreed")
      await press("Clean")
      act(() => {
        window.dispatchEvent(new Event("pagehide"))
      })
      expect(field("Text to clean").value).toBe("")
      await press("Bring back")
      expect(field("Answer").value).toBe("")
      expect(says("Dana")).toBe(false)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test("goes with the page when the session is over", async () => {
    const replace = vi
      .spyOn(window.location, "replace")
      .mockImplementation(() => undefined)
    stub.instead.set("/clean/find", { status: 401, body: {} })
    await type("Text to clean", TEXT)
    await press("Find the details")
    expect(replace).toHaveBeenCalledOnce()
  })
})

describe("cleaning a text", () => {
  test(
    "slides details out and back, and copies exactly what is on the screen",
    async () => {
      await start()
      expect(hidden()).toEqual([])
      expect(says("password removed")).toBe(true)
      expect(says("Maple7Lantern")).toBe(false)

      await arrow("End")
      expect(hidden()).toEqual([
        "Dana Whitlock",
        "northwind",
        "$1,850",
        "Friday",
      ])
      await arrow("ArrowLeft")
      expect(hidden()).toEqual(["Dana Whitlock", "northwind", "$1,850"])
      expect(slider().getAttribute("aria-valuetext")).toBe(
        "Up to People, 4 hidden"
      )

      await press("Copy clean text")
      expect(copied).toEqual([
        "Ask [Person WXV1] about [Company WXV4]. They want [Amount WXV2] by Friday. The password is [password removed] ok",
      ])
      expect(stub.saved.get("WXV")).toEqual({
        letters: "WXV",
        days: 7,
        items: [
          { n: 1, type: "Person", value: "Dana Whitlock" },
          { n: 4, type: "Company", value: "northwind" },
          { n: 2, type: "Amount", value: "$1,850" },
        ],
      })
      await arrow("Home")
      expect(hidden()).toEqual([])
      expect(container.textContent).toContain("Ask Dana Whitlock about")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "hides one detail with a tap, shows it with another, and forgets the taps",
    async () => {
      await start()
      await press("$1,850. Hide it")
      expect(hidden()).toEqual(["$1,850"])
      await press("Amount, hidden. Show $1,850")
      expect(hidden()).toEqual([])
      await press("$1,850. Hide it")
      await press("Undo taps")
      expect(hidden()).toEqual([])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "hides a word the owner taps or types, everywhere, and lets it go again",
    async () => {
      await start("My boat is a boat I like")
      const word = all("[data-at]", HTMLElement).find(
        (one) => one.textContent === "boat"
      )
      await act(async () => {
        word?.click()
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(hidden()).toEqual(["boat"])
      expect(says("My Detail WXV1 is a Detail WXV1 I like")).toBe(true)
      await type("Hide another word", "LIKE")
      await press("Hide")
      expect(hidden()).toEqual(["boat", "like"])
      await press("Detail, hidden. Show like")
      expect(hidden()).toEqual(["boat"])
      await type("Hide another word", "bo\u00E0t")
      await press("Hide")
      await press("Detail, hidden. Show boat")
      expect(hidden()).toEqual([])
      await type("Hide another word", "canoe")
      await press("Hide")
      expect(says("“canoe” isn’t in your text")).toBe(true)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "keeps a word and a tap that came while the names were looked for",
    async () => {
      stub.names = undefined
      await type("Text to clean", "I owe $20 to dana for the boat")
      await press("Find the details")
      await waitUntil(
        () =>
          container.querySelector('[aria-label="Hide another word"]') !== null,
        "no words field"
      )
      await press("$20. Hide it")
      await type("Hide another word", "boat")
      await press("Hide")
      expect(hidden()).toEqual(["$20", "boat"])
      await act(async () => {
        stub.answerNames({
          names: [{ type: "Person", value: "Dana" }],
          complete: true,
        })
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await until("Copy clean text")
      expect(hidden()).toEqual(["$20", "boat"])
      expect(says("dana")).toBe(true)
      await arrow("End")
      expect(hidden()).toContain("dana")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "shows nothing more after a better look than the owner chose to show",
    async () => {
      stub.names = undefined
      await type(
        "Text to clean",
        "My surgery with Dana Whitlock is booked at $900. Dana Whitlock owes $900 to robin vale."
      )
      await press("Find the details")
      await waitUntil(
        () =>
          container.querySelector('[aria-label="Hide another word"]') !== null,
        "no words field"
      )
      await arrow("End")
      const sentence = all("button", HTMLElement).find((one) =>
        (one.getAttribute("aria-label") ?? "").startsWith(
          "Private sentence, hidden"
        )
      )
      await act(async () => {
        sentence?.click()
        await Promise.resolve()
      })
      expect(hidden()).toEqual(["Dana Whitlock", "$900"])
      await act(async () => {
        stub.answerNames({
          names: [{ type: "Person", value: "Robin Vale" }],
          complete: true,
        })
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await until("Copy clean text")
      expect(hidden()).toEqual(["Dana Whitlock", "$900", "robin vale"])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "does not copy when the way back can't be kept",
    async () => {
      await start()
      await arrow("End")
      stub.instead.set("/clean/save", {
        status: 409,
        body: { code: "clean_full", message: "full" },
      })
      await press("Copy clean text")
      expect(copied).toEqual([])
      expect(
        says(
          "Nothing was copied. You have a hundred saved texts. Delete one first."
        )
      ).toBe(true)
      await type("Way back", "0")
      await press("Copy clean text")
      expect(copied).toHaveLength(1)
      expect(says("Copied.")).toBe(true)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "takes new letters when another device took these, and copies with them",
    async () => {
      await start()
      await arrow("End")
      let refused = false
      const answer = stub.fetch
      vi.stubGlobal("fetch", ((input, init) => {
        const url = typeof input === "string" ? input : ""
        if (url.endsWith("/clean/save") && !refused) {
          refused = true
          return Promise.resolve(
            Response.json(
              { code: "clean_letters_taken", message: "taken" },
              { status: 409 }
            )
          )
        }
        if (url.endsWith("/clean/find"))
          return answer(input, init).then(async (response) =>
            Response.json({ ...(await response.json()), letters: "KBN" })
          )
        return answer(input, init)
      }) satisfies typeof fetch)
      await press("Copy clean text")
      expect(copied[0]).toContain("[Person KBN1]")
      expect([...stub.saved.keys()]).toEqual(["KBN"])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "starts from a paste, and forgets the text for a new one",
    async () => {
      await act(async () => {
        const data = new DataTransfer()
        data.setData("text/plain", "I owe $20")
        field("Text to clean").dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: data,
          })
        )
        await Promise.resolve()
      })
      await until("Copy clean text")
      await press("New text")
      expect(field("Text to clean").value).toBe("")
      expect(says("$20")).toBe(false)
    },
    WAITING_TEST_TIMEOUT_MS
  )
})

describe("bringing an answer back", () => {
  const paste = async (answer: string) => {
    await press("Bring back")
    await type("Answer", answer)
    await waitUntil(
      () => container.querySelector('[data-slot="restored"]') !== null,
      "nothing came back"
    )
  }
  const DANA = {
    letters: "KBN",
    days: 7,
    items: [{ n: 1, type: "Person", value: "Dana Whitlock" }],
  } as const

  test(
    "puts details back from a saved text and says which it was",
    async () => {
      stub.saved.set("KBN", { ...DANA, items: [...DANA.items] })
      await paste("Hi [Person KBN1], pay at https://a.example/?q=[Person KBN1]")
      expect(says("Hi Dana Whitlock, pay")).toBe(true)
      expect(says("1 put back")).toBe(true)
      expect(says("1 left as they came")).toBe(true)
      await press("Copy the answer")
      expect(copied).toEqual([
        "Hi Dana Whitlock, pay at https://a.example/?q=[Person KBN1]",
      ])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "asks about a near miss and uses it on a yes",
    async () => {
      stub.saved.set("KBN", { ...DANA, items: [...DANA.items] })
      await paste("Hi [Persn KBN1] and [Person ZZZ1]")
      expect(
        says("The text you shared December 10 was deleted December 12")
      ).toBe(true)
      await press("[Persn KBN1]: is it Dana Whitlock?")
      await until("Hi Dana Whitlock and")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "says yes to the one that was asked about, not to its twin in a link",
    async () => {
      stub.saved.set("KBN", { ...DANA, items: [...DANA.items] })
      await paste("https://a.example/[Persn KBN1] and [Persn KBN1]")
      await press("[Persn KBN1]: is it Dana Whitlock?")
      await until("and Dana Whitlock")
      await press("Copy the answer")
      expect(copied).toEqual([
        "https://a.example/[Persn KBN1] and Dana Whitlock",
      ])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "puts another text's details back only when the owner says so",
    async () => {
      stub.saved.set("KBN", { ...DANA, items: [...DANA.items] })
      stub.saved.set("WXV", {
        letters: "WXV",
        days: 7,
        items: [{ n: 1, type: "Person", value: "Robin Vale" }],
      })
      await paste("[Person KBN1], [Person KBN1] and [Person WXV1]")
      expect(says("Dana Whitlock, Dana Whitlock and [Person WXV1]")).toBe(true)
      const other = all("button", HTMLElement).find((one) =>
        one.textContent.startsWith("Put back Robin Vale too")
      )
      await act(async () => {
        other?.click()
        await Promise.resolve()
      })
      await until("Dana Whitlock, Dana Whitlock and Robin Vale")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "never offers an older answer to copy under a newer one",
    async () => {
      stub.saved.set("KBN", { ...DANA, items: [...DANA.items] })
      await paste("Hi [Person KBN1]")
      stub.instead.set("/clean/restore", "unreachable")
      await type("Answer", "Bye [Person KBN1]")
      expect(says("Hi Dana Whitlock")).toBe(false)
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "lets the owner pick when the letters were lost, and delete a saved text",
    async () => {
      stub.saved.set("KBN", { ...DANA, items: [...DANA.items] })
      await start("I owe $20")
      await arrow("End")
      await press("Copy clean text")
      await paste("Hi [Person 1]")
      expect(says("Which text was it? Pick it below.")).toBe(true)
      const [, second] = all("button", HTMLElement).filter(
        (one) => one.textContent === "This one"
      )
      await act(async () => {
        second?.click()
        await Promise.resolve()
      })
      await until("Hi Dana Whitlock")
      await press("Delete Dana Whitlock")
      expect([...stub.saved.keys()]).toEqual(["WXV"])
      stub.instead.set("/clean/delete", "unreachable")
      await press("Delete $20")
      expect(alerts()).toEqual([
        "Your Mac isn’t answering. Check that it’s on and connected.",
      ])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "says when the saved texts could not be loaded, and tries again",
    async () => {
      stub.saved.set("KBN", { ...DANA, items: [...DANA.items] })
      stub.instead.set("/clean/saved", "unreachable")
      await act(async () => {
        root.render(<CleanCard key="opened again" />)
        await Promise.resolve()
      })
      await press("Bring back")
      await until("Couldn't load your saved texts.")
      expect(alerts()).toEqual(["Couldn't load your saved texts."])
      stub.instead.delete("/clean/saved")
      await press("Retry")
      await until("Dana Whitlock")
      expect(alerts()).toEqual([])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "uses the text on the screen before it is saved, and points out a new figure",
    async () => {
      await start()
      await arrow("End")
      await paste("[Person WXV1] owes $99")
      expect(says("the text you have open")).toBe(true)
      expect(says("1 left as they came")).toBe(true)
    },
    WAITING_TEST_TIMEOUT_MS
  )
})

const card = () => <CleanCard />
const clean = async (into: HTMLElement) => {
  const area = into.querySelector("textarea")
  await act(async () => {
    Reflect.set(HTMLTextAreaElement.prototype, "value", "I owe $20", area)
    area?.dispatchEvent(new Event("input", { bubbles: true }))
    await Promise.resolve()
  })
  await act(async () => {
    into.querySelector("form")?.requestSubmit()
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
}

test("clean card: empty, it says nothing", () => {
  expect(field("Text to clean").value).toBe("")
  expect(container.querySelector("[role=alert]")).toBeNull()
})

describeStates("clean card", [
  {
    state: "gate unreachable",
    render: card,
    fetch: { kind: "network-failure" },
    settle: clean,
    role: "alert",
    message: "Your Mac isn’t answering. Check that it’s on and connected.",
  },
  {
    state: "signed out",
    render: card,
    fetch: { kind: "response", status: 401 },
    settle: clean,
    role: "alert",
    message: "Your session ended. Sign in again.",
  },
  {
    state: "error",
    render: card,
    fetch: { kind: "response", status: 500 },
    settle: clean,
    role: "alert",
    message: "eido can’t do that right now. Try again.",
  },
])

test(
  "holds Copy while the Mac looks for names, and says when some may be missed",
  async () => {
    stub.names = undefined
    await type("Text to clean", TEXT)
    await press("Find the details")
    await until("Looking for names…")
    expect(button("Looking for names…").hasAttribute("disabled")).toBe(true)
    await press("New text")
    stub.instead.set("/clean/names", "unreachable")
    await start()
    expect(says("Names may be missed. Read it before you share it.")).toBe(true)
  },
  WAITING_TEST_TIMEOUT_MS
)
