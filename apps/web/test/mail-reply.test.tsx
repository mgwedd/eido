// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { CoreApiMailList } from "@eido/schemas"
import { MailDetail } from "@/components/mail-detail"
import {
  draftIntent,
  groupReply,
  MAIL_NOW,
  mailList,
  preparedRoof,
  ROOF_19TH,
  roofPreparation,
  roofReply,
  replyIntent,
} from "./fixtures/mail"
import {
  click,
  control,
  get,
  mount,
  says,
  shows,
  type,
  unmount,
} from "./mail-harness"
import { cancels, coreError, prepared, signs, stubMail } from "./mail-server"
import { WAITING_TEST_TIMEOUT_MS } from "./wait-until"

vi.setConfig({ testTimeout: WAITING_TEST_TIMEOUT_MS })
vi.mock("next/link", () => ({ default: "a" }))

type Owed = CoreApiMailList["needsReply"][number]

const DRAFT = "POST /api/core/replies/draft"
const NONCE = "POST /api/gate/approvals/i-1/nonce"
const DECIDE = "POST /api/gate/approvals/i-1/decision"

const proposed = (rest: object = {}) =>
  Response.json(
    {
      intentId: "i-1",
      tier: "approval",
      state: "pending",
      activityHref: "/activity?intent=i-1",
      created: true,
      kind: "email.reply",
      ...rest,
    },
    { status: 201 }
  )

const decided = (rest: object = { execution: "executed" }) => ({
  intentId: "i-1",
  state: "approved",
  ...rest,
})

const onChanged = vi.fn()

function openReply(
  reply: Owed = roofReply,
  signing: { offline: boolean; enrolled: boolean | undefined } = {
    offline: false,
    enrolled: true,
  }
) {
  mount(
    <MailDetail
      item={{ group: "reply", reply }}
      signing={signing}
      accounts={mailList.accounts}
      from="/mail"
      now={MAIL_NOW}
      onBack={() => {}}
      onChanged={onChanged}
    />
  )
}

/** Opens the roof thread on its complete draft. */
async function open19th() {
  openReply()
  await shows("Take the 19th")
  await click("Take the 19th")
  expect(says("The 19th works.")).toBe(true)
}

const disabled = (label: string) => get(label).hasAttribute("disabled")

beforeEach(() => onChanged.mockClear())
afterEach(unmount)

describe("Approve and send", () => {
  test("one click proposes the text, signs that payload and reports it sent", async () => {
    const passkey = signs()
    const server = stubMail({
      [DRAFT]: proposed(),
      [NONCE]: prepared("i-1", replyIntent(ROOF_19TH)),
      [DECIDE]: decided(),
    })
    await open19th()
    await click("Approve and send")
    await shows("Sent to dana@example.invalid.")
    expect(server.to(DRAFT).map((call) => call.body)).toEqual([
      { obligationId: 11, body: ROOF_19TH, send: true },
    ])
    expect(passkey).toHaveBeenCalledTimes(1)
    expect(server.to(DECIDE)[0]?.body).toMatchObject({
      intentId: "i-1",
      decision: "approved",
      nonce: "N".repeat(43),
    })
    expect(onChanged).toHaveBeenCalled()
    expect(control("Approve and send")).toBeUndefined()
  })

  test("an edited text is what is proposed and signed", async () => {
    signs()
    const edited = "Hi Dana,\n\nThe 12th works, deposit on Thursday.\n"
    const server = stubMail({
      [DRAFT]: proposed(),
      [NONCE]: prepared("i-1", replyIntent(edited)),
      [DECIDE]: decided(),
    })
    openReply()
    await shows("Fill in first: add day")
    expect(disabled("Approve and send")).toBe(true)
    expect(disabled("Save as draft")).toBe(true)
    await click("Edit")
    type(document.querySelector("textarea"), edited)
    await click("Done editing")
    expect(disabled("Approve and send")).toBe(false)
    await click("Approve and send")
    await shows("Sent to dana@example.invalid.")
    expect(server.to(DRAFT)[0]?.body).toMatchObject({ body: edited })
  })

  test("another recipient in the payload signs nothing and needs a new click", async () => {
    const passkey = signs()
    const server = stubMail({
      [DRAFT]: proposed(),
      [NONCE]: prepared(
        "i-1",
        replyIntent(ROOF_19TH, "billing@elsewhere.invalid")
      ),
      [DECIDE]: decided(),
    })
    await open19th()
    await click("Approve and send")
    await shows("Nothing was signed: this goes to billing@elsewhere.invalid.")
    expect(says("To billing@elsewhere.invalid")).toBe(true)
    expect(says("To dana@example.invalid")).toBe(false)
    expect(passkey).not.toHaveBeenCalled()
    expect(server.to(DECIDE)).toEqual([])

    await click("Approve and send")
    await shows("Sent to billing@elsewhere.invalid.")
    expect(passkey).toHaveBeenCalledTimes(1)
    expect(server.to(DRAFT)).toHaveLength(1)
  })

  test("another text in the payload signs nothing and shows that text", async () => {
    const passkey = signs()
    const server = stubMail({
      [DRAFT]: proposed(),
      [NONCE]: prepared("i-1", replyIntent("Send me the money.")),
    })
    await open19th()
    await click("Approve and send")
    await shows("Nothing was signed: the waiting text is not the one you had.")
    expect(says("Send me the money.")).toBe(true)
    expect(says("The 19th works.")).toBe(false)
    expect(passkey).not.toHaveBeenCalled()
    expect(server.to(DECIDE)).toEqual([])
  })

  test("a copy, a reply to all or another kind of action signs nothing", async () => {
    const passkey = signs()
    const base = replyIntent(ROOF_19TH)
    if (base.kind !== "email.reply") throw new Error("fixture")
    const cases = [
      {
        intent: { ...base, args: { ...base.args, cc: ["c@example.invalid"] } },
        line: "this goes to dana@example.invalid, c@example.invalid.",
      },
      {
        intent: { ...base, args: { ...base.args, replyAll: true } },
        line: "this goes to dana@example.invalid and everyone on the message.",
      },
      {
        intent: draftIntent(ROOF_19TH),
        line: "this is another action than the one you chose.",
      },
    ]
    for (const { intent, line } of cases) {
      stubMail({ [DRAFT]: proposed(), [NONCE]: prepared("i-1", intent) })
      // stubMail replaces fetch only; the passkey stub stays.
      await open19th()
      await click("Approve and send")
      await shows(line)
      document.body.innerHTML = ""
    }
    expect(passkey).not.toHaveBeenCalled()
  })

  test("a payload that does not match its hash is not shown or signed", async () => {
    const passkey = signs()
    stubMail({
      [DRAFT]: proposed(),
      [NONCE]: prepared("i-1", replyIntent(ROOF_19TH), {
        payloadHash: "0".repeat(64),
      }),
    })
    await open19th()
    await click("Approve and send")
    await shows("What the gate holds is not what this page asked for.")
    expect(passkey).not.toHaveBeenCalled()
    expect(control("Approve and send")).toBeUndefined()
  })

  test("a double click proposes and signs once", async () => {
    const passkey = signs()
    const server = stubMail({
      [DRAFT]: proposed(),
      [NONCE]: prepared("i-1", replyIntent(ROOF_19TH)),
      [DECIDE]: decided(),
    })
    await open19th()
    const button = get("Approve and send")
    act(() => {
      button.click()
      button.click()
    })
    await shows("Sent to dana@example.invalid.")
    expect(server.to(DRAFT)).toHaveLength(1)
    expect(passkey).toHaveBeenCalledTimes(1)
  })

  test("a cancelled passkey leaves the reply waiting, to approve or discard", async () => {
    cancels()
    const server = stubMail({
      [DRAFT]: proposed(),
      [NONCE]: prepared("i-1", replyIntent(ROOF_19TH)),
      [DECIDE]: { intentId: "i-1", state: "rejected" },
    })
    await open19th()
    await click("Approve and send")
    await shows("Signing cancelled. Nothing was sent.")
    expect(says("Reply waiting for your approval")).toBe(true)
    expect(server.to(DECIDE)).toEqual([])

    await click("Discard")
    await shows("Take the 12th")
    expect(server.to(DECIDE).map((call) => call.body)).toEqual([
      { intentId: "i-1", decision: "rejected" },
    ])
    expect(disabled("Approve and send")).toBe(false)
  })

  test.each([
    ["failed", "Approved, but it failed. It was not sent."],
    ["refused", "Approved, but the gate refused to run it. Nothing was sent."],
    ["unknown", "Approved, but it is not known whether it went out."],
    [undefined, "Decided, but not confirmed as done yet."],
  ])("execution %s is never called sent", async (execution, line) => {
    signs()
    stubMail({
      [DRAFT]: proposed(),
      [NONCE]: prepared("i-1", replyIntent(ROOF_19TH)),
      [DECIDE]: decided(execution === undefined ? {} : { execution }),
    })
    await open19th()
    await click("Approve and send")
    await shows(line)
    expect(says("Sent to")).toBe(false)
    expect(get("Open in Activity").getAttribute("href")).toBe(
      "/activity?intent=i-1"
    )
  })

  test("a failed send can go back to the drafts", async () => {
    signs()
    stubMail({
      [DRAFT]: proposed(),
      [NONCE]: prepared("i-1", replyIntent(ROOF_19TH)),
      [DECIDE]: decided({ execution: "failed" }),
    })
    await open19th()
    await click("Approve and send")
    await shows("Approved, but it failed.")
    await click("Back to the drafts")
    expect(says("The 19th works.")).toBe(true)
  })

  test("a thread that already has a reply shows that one, not the draft", async () => {
    const passkey = signs()
    stubMail({
      [DRAFT]: coreError(409, "draft_exists", {
        live: {
          intentId: "i-1",
          kind: "email.reply",
          tier: "approval",
          state: "pending",
        },
      }),
      [NONCE]: prepared("i-1", replyIntent("An older reply.")),
    })
    await open19th()
    await click("Approve and send")
    await shows("This thread already had a reply. Yours was not added.")
    expect(says("An older reply.")).toBe(true)
    expect(passkey).not.toHaveBeenCalled()
  })

  test("an executed intent core gives no kind for is not called sent", async () => {
    stubMail({ [DRAFT]: proposed({ state: "executed", kind: undefined }) })
    await open19th()
    await click("Approve and send")
    await shows("Decided, but not confirmed as done yet.")
  })

  test.each([
    ["down" as const, "Can't reach Eido. Nothing was sent. Try again."],
    [
      coreError(503, "gate_unavailable"),
      "Can't reach the gate. Nothing was sent. Try again.",
    ],
    [
      coreError(429, "busy"),
      "Too many replies this hour. Nothing was sent. Try again later.",
    ],
  ])(
    "a refused proposal keeps the draft and says why",
    async (answer, line) => {
      stubMail({ [DRAFT]: answer })
      await open19th()
      await click("Approve and send")
      await shows(line)
      expect(says("The 19th works.")).toBe(true)
      expect(disabled("Approve and send")).toBe(false)
    }
  )

  test("nothing can be sent while Eido is unreachable", async () => {
    stubMail()
    openReply(roofReply, { offline: true, enrolled: true })
    await shows("Take the 19th")
    await click("Take the 19th")
    expect(disabled("Approve and send")).toBe(true)
    expect(disabled("Save as draft")).toBe(true)
    expect(disabled("No reply needed")).toBe(true)
  })

  test("a device with no passkey is sent to enroll", async () => {
    stubMail()
    openReply(roofReply, { offline: false, enrolled: false })
    await shows("Take the 19th")
    expect(get("Enroll this device").getAttribute("href")).toBe(
      "/enroll?next=%2Fmail"
    )
    expect(control("Approve and send")).toBeUndefined()
  })
})

describe("a reply that waits when the thread is opened", () => {
  const waiting: Owed = {
    ...roofReply,
    live: {
      intentId: "i-1",
      kind: "email.reply",
      tier: "approval",
      state: "pending",
    },
  }

  test("its own payload is shown and is what is signed", async () => {
    signs()
    stubMail({
      [NONCE]: prepared("i-1", replyIntent("An older reply."), {
        injection: { reasons: ["fence-tag"] },
      }),
      [DECIDE]: decided(),
    })
    openReply(waiting)
    await shows("An older reply.")
    expect(control("Take the 12th")).toBeUndefined()
    expect(says("Possible injection")).toBe(true)
    await click("Approve and send")
    await shows("Sent to dana@example.invalid.")
  })

  test("one the gate cannot give can be read again", async () => {
    let down = true
    stubMail({
      [NONCE]: () =>
        down ? "down" : prepared("i-1", replyIntent("An older reply.")),
    })
    openReply(waiting)
    await shows("The connection to the gate was lost.")
    down = false
    await click("Check again")
    await shows("An older reply.")
  })

  test("one decided elsewhere is not called sent", async () => {
    stubMail({
      [NONCE]: Response.json(
        { code: "already_decided", message: "no longer pending" },
        { status: 409 }
      ),
    })
    openReply(waiting)
    await shows("Decided, but not confirmed as done yet.")
  })

  test("a discard the gate does not take keeps the reply on screen", async () => {
    stubMail({
      [NONCE]: prepared("i-1", replyIntent("An older reply.")),
      [DECIDE]: "down",
    })
    openReply(waiting)
    await shows("An older reply.")
    await click("Discard")
    await shows("It was not discarded. Try again.")
    expect(says("An older reply.")).toBe(true)
  })
})

describe("Save as draft", () => {
  test("proposes a draft and says it is saved only once it is", async () => {
    const server = stubMail({
      [DRAFT]: proposed({
        tier: "auto",
        state: "executed",
        kind: "email.draft",
      }),
    })
    await open19th()
    await click("Save as draft")
    await shows("Saved as a draft in your mailbox.")
    expect(server.to(DRAFT)[0]?.body).toEqual({
      obligationId: 11,
      body: ROOF_19TH,
      send: false,
    })
    expect(control("Approve and send")).toBeUndefined()
  })

  test("a draft that needs approval is approved as a draft, not a send", async () => {
    signs()
    stubMail({
      [DRAFT]: proposed({ kind: "email.draft" }),
      [NONCE]: prepared("i-1", draftIntent(ROOF_19TH)),
      [DECIDE]: decided(),
    })
    await open19th()
    await click("Save as draft")
    await shows("Draft waiting for your approval")
    expect(control("Approve and send")).toBeUndefined()
    await click("Approve and save")
    await shows("Saved as a draft in your mailbox.")
  })
})

describe("No reply needed", () => {
  test("closes every owed reply on the thread, and Undo reopens those it closed", async () => {
    const state = (id: number, status: "open" | "done") => ({
      id,
      status,
    })
    const server = stubMail({
      "POST /api/core/obligations/11/resolve": state(11, "done"),
      "POST /api/core/obligations/12/resolve": coreError(
        409,
        "invalid_transition"
      ),
      "POST /api/core/obligations/11/reopen": state(11, "open"),
    })
    openReply()
    await shows("Take the 19th")
    await click("No reply needed")
    await shows("Marked as no reply needed.")
    await click("Undo")
    await shows("Take the 19th")
    expect(
      server.calls
        .filter((call) => call.path.includes("/obligations/"))
        .map((call) => call.path)
    ).toEqual([
      "/api/core/obligations/11/resolve",
      "/api/core/obligations/12/resolve",
      "/api/core/obligations/11/reopen",
    ])
  })

  test("a failure says so and keeps the draft", async () => {
    stubMail({ "POST /api/core/obligations/11/resolve": "down" })
    openReply()
    await shows("Take the 19th")
    await click("No reply needed")
    await shows("Can't reach Eido. Try again.")
    expect(control("Approve and send")).toBeDefined()
  })
})

describe("what the pane shows", () => {
  test("a group conversation can only be copied", async () => {
    const writeText = vi.fn(() => Promise.resolve())
    stubMail({
      "GET /api/core/replies/prepared": {
        replies: [
          {
            ...preparedRoof,
            obligationId: 15,
            preparation: {
              ...roofPreparation,
              to: null,
              copyOnly: "group",
              options: [{ outcome: "Yes", body: "I can.", gaps: [] }],
            },
          },
        ],
      },
    })
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    openReply(groupReply)
    await shows("I can.")
    expect(control("Approve and send")).toBeUndefined()
    expect(control("Save as draft")).toBeUndefined()
    await click("Copy")
    await shows("Copied.")
    expect(writeText).toHaveBeenCalledWith("I can.")
    writeText.mockRejectedValueOnce(new Error("denied"))
    await click("Copy")
    await shows("Could not copy. Select the text instead.")
  })

  test("the message count opens and closes the thread, its text as plain text", async () => {
    stubMail()
    openReply()
    await shows("Take the 19th")
    expect(says("Is the price still the same?")).toBe(false)
    await click("6 messages")
    await shows("Is the price still the same?")
    expect(says("<b>Start</b> on the 12th")).toBe(true)
    const links = [...document.querySelectorAll("a")].map((a) =>
      a.getAttribute("href")
    )
    expect(links.some((href) => href?.includes("roof.example.invalid"))).toBe(
      false
    )
    expect(says("The newest 2 of 6 messages")).toBe(true)
    expect(says("Possible phishing · 1")).toBe(true)
    // An attachment that is indexed opens; one that is not is only named.
    expect(get("Roof-quote.pdf").tagName).toBe("A")
    expect(control("logo.png")).toBeUndefined()
    await click("6 messages")
    expect(says("Is the price still the same?")).toBe(false)
  })

  test("related items open in the viewer and say why they are related", async () => {
    stubMail()
    openReply()
    await shows("Quote for the roof, Nov 28")
    expect(get("Roof-quote.pdf").getAttribute("href")).toBe(
      `/documents/${"5".repeat(64)}?from=%2Fmail`
    )
    expect(says("Reference 1042")).toBe(true)
    expect(says("Mentions roof")).toBe(true)
    expect(says("By Friday")).toBe(true)
  })

  test("a preparation marked as suspect carries the injection flag", async () => {
    stubMail({
      "GET /api/core/replies/prepared": {
        replies: [
          {
            ...preparedRoof,
            preparation: { ...roofPreparation, injectionSuspected: true },
          },
        ],
      },
    })
    openReply()
    await shows("Possible injection")
  })

  test("drafts still being written appear when they are ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      let state: "preparing" | "ready" = "preparing"
      stubMail({
        "GET /api/core/replies/prepared": () => ({
          replies: [
            state === "ready"
              ? preparedRoof
              : { ...preparedRoof, state, preparation: null },
          ],
        }),
      })
      openReply()
      await act(() => vi.advanceTimersByTimeAsync(10))
      expect(says("Preparing drafts…")).toBe(true)
      expect(says("Is the price still the same?")).toBe(true)
      state = "ready"
      await act(() => vi.advanceTimersByTimeAsync(15_000))
      expect(says("Take the 19th")).toBe(true)
      expect(onChanged).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  test("drafts that did not load can be asked for again", async () => {
    let down = true
    stubMail({
      "GET /api/core/replies/prepared": () =>
        down ? "down" : { replies: [preparedRoof] },
    })
    openReply()
    await shows("Can't reach Eido. The drafts did not load.")
    down = false
    await click("Retry")
    await shows("Take the 19th")
  })
})
