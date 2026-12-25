// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { PasswordNotice } from "@eido/schemas"
import PasswordsCard from "../components/things/passwords"
import { clearUserCaches } from "../lib/clear-user-caches"
import { MANAGERS, MANAGER_IDS } from "../lib/passwords"
import { passwordNotice } from "./fixtures/access"
import { stood } from "./stood"
import { answerFetch, cardPage, refusal, type Asked } from "./thing-harness"

const PATH = "/api/core/password-notice"
const page = cardPage()
const replace = vi.fn()

type Item = PasswordNotice["items"][number]
const mail: Item = {
  documentId: "a".repeat(64),
  source: "gmail",
  title: "Boat papers",
  occurredAt: "2030-01-05T12:00:00.000Z",
  acts: ["archive", "trash"],
}
const one = (item: Item = mail, count = 1) =>
  passwordNotice({ count, items: [item] })

const intent = { intentId: "int_1", tier: "approval", state: "pending" }
/** Core as it should answer; `over` answers first. */
const serve = (
  item: Item = mail,
  over: (asked: Asked) => unknown = () => undefined
) => {
  let count = 1
  return answerFetch((asked) => {
    const answer = over(asked)
    if (answer !== undefined) return answer
    if (asked.path === `${PATH}/tidy`)
      return Response.json(intent, { status: 201 })
    if (asked.path !== PATH) return undefined
    if (asked.method === "GET") return one(item, count)
    count = 0
    return passwordNotice({ count: 0, items: [] })
  })
}
const show = (id: string | null = mail.documentId) =>
  page.show(<PasswordsCard params={id === null ? {} : { id }} size="card" />)
const posts = (asked: readonly Asked[]) =>
  asked
    .filter(({ method }) => method === "POST")
    .map(({ path, body }) => [path, body])
async function pick(id: string) {
  const select = page.el().querySelector("select")
  if (select === null) throw new Error("no list of managers")
  act(() => {
    select.value = id
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await page.settle()
}
const links = () =>
  [...page.el().querySelectorAll("a")].map((link) => link.getAttribute("href"))

beforeEach(() => {
  replace.mockClear()
  vi.spyOn(window.location, "replace").mockImplementation(replace)
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe("moving one password", () => {
  test("says where it is written and walks through three steps", async () => {
    const asked = serve()
    await show()
    expect(asked).toMatchObject([
      { method: "GET", path: PATH, query: { id: mail.documentId } },
    ])
    expect(page.text()).toContain("Boat papers")
    expect(page.text()).toContain("A password is written in this email")
    expect(page.href(`See ${String(mail.title)}`)).toBe(
      `/?open=document&id=${mail.documentId}`
    )
    expect(page.el().querySelectorAll("ol > li")).toHaveLength(3)
    // Nothing is offered for the mail before the password was changed.
    expect(page.find("Move it to trash")).toEqual([])
  })

  test("invariant: links to no site but the manager the owner picked", async () => {
    serve({ ...mail, title: "Sign in at https://bank.example.invalid/login" })
    await show()
    const own = `/?open=document&id=${mail.documentId}`
    expect(links()).toEqual([own])
    for (const id of MANAGER_IDS) {
      await pick(id)
      const manager = MANAGERS[id]
      expect(links()).toEqual([
        own,
        ...("href" in manager ? [manager.href] : []),
      ])
      if (!("href" in manager)) expect(page.text()).toContain(manager.how)
    }
  })

  test("opens the manager in a page of its own that learns nothing of eido", async () => {
    serve()
    await show()
    await pick("bitwarden")
    const link = page.get("Open Bitwarden")
    expect(link.getAttribute("target")).toBe("_blank")
    expect(link.getAttribute("rel")).toBe("noopener noreferrer")
  })

  test("favors no manager, and remembers the pick until sign-out", async () => {
    serve()
    await show()
    const value = () => page.el().querySelector("select")?.value
    expect(value()).toBe("")
    const names = MANAGER_IDS.filter((id) => id !== "other").map(
      (id) => MANAGERS[id].name
    )
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)))
    await pick("proton")
    await show(null)
    expect(value()).toBe("proton")
    clearUserCaches()
    await show()
    expect(value()).toBe("")
  })

  test("once it is changed, puts the item away and offers to move the mail", async () => {
    const asked = serve()
    await show()
    await page.press("I changed it")
    expect(posts(asked)).toEqual([
      [PATH, { answer: "seen", documentId: mail.documentId }],
    ])
    expect(page.text()).toContain("eido will not raise this one again")
    // The button is gone, so the focus is on the line that says it worked.
    expect(document.activeElement?.textContent).toContain("Done.")
    // The second half of a double press moves nothing.
    await page.press("Move it to trash")
    expect(posts(asked)).toHaveLength(1)
    await stood()
    await page.press("Move it to trash")
    expect(posts(asked).at(-1)).toEqual([
      `${PATH}/tidy`,
      { documentId: mail.documentId, act: "trash" },
    ])
    // Nothing moved: the owner approves it where everything else waits.
    expect(page.open).toHaveBeenCalledWith("waiting", { intent: "int_1" })
    expect(page.text()).toContain("Approve moving the email to trash")
    page.open.mockClear()
    await page.press("Open")
    expect(page.open).toHaveBeenCalledWith("waiting", { intent: "int_1" })
  })

  test("says that another copy of a Proton mail stays", async () => {
    serve({ ...mail, source: "proton", acts: ["trash"] })
    await show()
    await page.press("I changed it")
    expect(page.text()).toContain("A copy in another folder, such as Sent")
  })

  test("put away elsewhere, the clean-up takes no press meant for the steps", async () => {
    let count = 1
    const asked = serve(mail, ({ method }) =>
      method === "GET" ? one(mail, count) : undefined
    )
    await show()
    count = 0
    await page.comeBack()
    await page.press("Archive it")
    expect(posts(asked)).toEqual([])
    await stood()
    await page.press("Archive it")
    expect(posts(asked)).toHaveLength(1)
  })

  test("an item put away before still offers the clean-up", async () => {
    serve(mail, ({ method }) => (method === "GET" ? one(mail, 0) : undefined))
    await show()
    expect(page.find("I changed it")).toEqual([])
    await vi.waitFor(() =>
      expect(page.get("Archive it").hasAttribute("disabled")).toBe(false)
    )
    await page.press("Archive it")
    expect(page.text()).toContain("Approve archiving the email")
  })

  test.each([
    ["messages", "out of the text too: delete it in Messages."],
    ["files", "out of the file too: edit or delete it yourself."],
    ["things", "out of the to-do too: edit its notes in Things."],
    ["gmail", "out of the email too: delete it in your mail app."],
  ])("for %s it says where to take it out", async (source, line) => {
    serve({ documentId: mail.documentId, source, acts: [] })
    await show()
    await page.press("I changed it")
    expect(page.text()).toContain(line)
    expect(page.find("Move it to trash")).toEqual([])
  })

  test("a step that did not work says so and can be tried again", async () => {
    let down = true
    const asked = serve(mail, ({ method, path }) =>
      method === "POST" && down
        ? path === PATH
          ? new Response(null, { status: 502 })
          : refusal("connector_paused", 409)
        : undefined
    )
    await show()
    await page.press("I changed it")
    expect(page.alert()).toBe("Can't reach eido. Try again.")
    down = false
    await page.press("I changed it")
    down = true
    await stood()
    await page.press("Archive it")
    expect(page.alert()).toBe("This account is paused. Nothing was moved.")
    expect(page.open).not.toHaveBeenCalled()
    down = false
    await page.press("Archive it")
    expect(page.alert()).toBeNull()
    expect(posts(asked)).toHaveLength(4)
  })

  test("an item with no password in it any more has nothing to move", async () => {
    serve(mail, () => refusal("not_found", 404))
    await show()
    expect(page.text()).toContain("There is nothing to move.")
  })

  test("when it cannot be read it says so, and tries again", async () => {
    let down = true
    serve(mail, () => (down ? new Response(null, { status: 502 }) : undefined))
    await show()
    expect(page.alert()).toBe("This could not be read.")
    down = false
    await page.press("Retry")
    expect(page.text()).toContain("Boat papers")
  })

  test("asks to sign in again when the session ended", async () => {
    let ended = true
    serve(mail, () => (ended ? new Response(null, { status: 401 }) : undefined))
    await show()
    expect(replace).toHaveBeenCalledTimes(1)
    ended = false
    await show("b".repeat(64))
    ended = true
    await page.press("I changed it")
    expect(replace).toHaveBeenCalledTimes(2)
  })

  test("keeps the steps when the owner comes back from their manager", async () => {
    let down = false
    const asked = serve(mail, () =>
      down ? new Response(null, { status: 502 }) : undefined
    )
    await show()
    await pick("firefox")
    down = true
    await page.comeBack()
    expect(asked).toHaveLength(2)
    expect(page.alert()).toBeNull()
    expect(page.text()).toContain(MANAGERS.firefox.how)
  })
})

describe("every password found", () => {
  const all = (over: Partial<PasswordNotice>) =>
    answerFetch(() => passwordNotice(over))

  test("leads to each of them", async () => {
    all({
      count: 7,
      items: [
        mail,
        {
          documentId: "t1",
          source: "messages",
          occurredAt: "2030-01-06T09:00:00.000Z",
          acts: [],
        },
      ],
    })
    await show(null)
    expect(page.href("Move the password in Boat papers")).toBe(
      `/?open=passwords&id=${mail.documentId}`
    )
    expect(page.href("Move the password in Messages · Jan 6")).toBe(
      "/?open=passwords&id=t1"
    )
    // The day stands in the name, so it is not said again.
    expect(page.text().match(/Jan 6/gu)).toHaveLength(1)
    expect(page.text()).toContain("and 5 more")
  })

  test("says when there is none, or reminders are off", async () => {
    all({ count: 0, items: [] })
    await show(null)
    expect(page.text()).toContain("No written-down password waits for you")
    answerFetch(({ method }) =>
      passwordNotice({ off: method === "GET", count: 0, items: [] })
    )
    await page.comeBack()
    await page.press("Turn on")
    expect(page.text()).toContain("No written-down password waits for you")
  })

  test("says when it could not be read", async () => {
    answerFetch(() => new Response(null, { status: 502 }))
    await show(null)
    expect(page.alert()).toBe("What eido found could not be read.")
    all({ count: 0, items: [] })
    await page.press("Retry")
    expect(page.alert()).toBeNull()
    expect(page.text()).toContain("No written-down password waits for you")
  })
})
