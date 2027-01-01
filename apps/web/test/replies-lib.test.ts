import { describe, expect, test } from "vitest"
import type { CoreApiMailLiveIntent } from "@eido/schemas"
import {
  approvalText,
  differenceOf,
  messageIn,
  messageOnScreen,
  recipients,
} from "@/lib/replies/approve"
import { refusalText } from "@/lib/replies/core"
import { closingFailure, owingSubject, pausedMail } from "@/lib/replies/owing"
import {
  endOf,
  endText,
  markOf,
  phaseNow,
  phaseWord,
  WRITE,
  type Done,
  type End,
  type Phase,
} from "@/lib/replies/phase"
import {
  exact,
  gapsIn,
  isUnfinished,
  oneLine,
  plain,
} from "@/lib/replies/plain"
import {
  answerBy,
  archiveLabel,
  dayOf,
  dayText,
  longestFirst,
  sendsFrom,
  waitedText,
  waiterOf,
  waitingTitle,
} from "@/lib/replies/waiter"
import { gmail } from "./fixtures/connectors"
import { NOW, reply } from "./fixtures/ledger"
import {
  draftIntent,
  kai,
  KAI,
  ledger,
  mailList,
  marina,
  on,
  replyIntent,
  text,
  TEXT,
  textIntent,
} from "./fixtures/replies"
import { waits } from "./replies-server"

describe("text from outside", () => {
  test("loses what cannot be seen, and keeps lines and joined emoji", () => {
    expect(plain("pay\u202e\u200b me\u0000\r\nnow\t\u{e0041}")).toBe(
      "pay me\nnow\t"
    )
    expect(plain("👩\u200d🔧")).toBe("👩\u200d🔧")
  })
  test("shows a mark for it where something is signed", () => {
    expect(exact("kai\u200b@example.invalid")).toBe("kai\ufffd@example.invalid")
  })
  test("on one line, with a word for nothing at all", () => {
    expect(oneLine(" a\n\u200b b ", "none")).toBe("a b")
    expect(oneLine("\u202e ", "none")).toBe("none")
    expect(oneLine(null, "none")).toBe("none")
  })
  test("a gap is found where it stands, and a broken one still stops a send", () => {
    expect(gapsIn("On [[ day ]] at [[time]].")).toEqual([
      { label: "day", start: 3, end: 12 },
      { label: "time", start: 16, end: 24 },
    ])
    expect(isUnfinished("See you [[time")).toBe(true)
    expect(isUnfinished(" \n")).toBe(true)
    expect(isUnfinished("See you [at 5]")).toBe(false)
  })
})

describe("who waits", () => {
  const byId = new Map(ledger.map((row) => [row.id, row]))

  test("one per conversation, since the oldest message without an answer", () => {
    expect(waiterOf(kai, byId)).toMatchObject({
      id: "11",
      since: on(10),
      docs: [
        kai.row.documentId,
        ...[12, 11].map((id) => byId.get(id)?.source.documentId),
      ],
      obligationId: 12,
      obligationIds: [12, 11],
    })
    // Without the ledger's dates the newest message has to do.
    expect(waiterOf(kai, new Map()).since).toBe(on(18))
  })
  test("longest first, and one without a date last", () => {
    const at = (name: string, since: string | null) => ({
      ...waiterOf(kai, byId),
      who: name,
      since,
    })
    expect(
      longestFirst([
        at("none", null),
        at("new", on(20)),
        at("unread date", "soon"),
        at("old", on(2)),
      ]).map(({ who }) => who)
    ).toEqual(["old", "new", "none", "unread date"])
  })
  test("the title counts people, not conversations", () => {
    const one = waiterOf(kai, byId)
    const two = waiterOf(marina, byId)
    expect(waitingTitle([])).toBe("You owe no replies")
    expect(waitingTitle([one, { ...one, address: KAI.toUpperCase() }])).toBe(
      "1 person waits for a reply"
    )
    expect(waitingTitle([one, two])).toBe("2 people wait for a reply")
    expect(
      waitingTitle([
        { ...one, address: null, who: "A" },
        { ...two, address: null, who: "B" },
      ])
    ).toBe("2 people wait for a reply")
  })
})

describe("days and counts", () => {
  test("waiting counts this device's days, not hours", () => {
    const now = new Date(2026, 9, 22, 1)
    expect(waitedText(on(22, 0), now)).toBe("today")
    expect(waitedText(on(21, 23), now)).toBe("1 day")
    expect(waitedText(on(12), now)).toBe("10 days")
    // A clock ahead of this one.
    expect(waitedText(on(23), now)).toBe("today")
    expect(waitedText("soon", now)).toBeNull()
    expect(waitedText(null, now)).toBeNull()
  })
  test.each([
    ["2026-10-22", "today", "answer by today"],
    ["2026-10-23", "tomorrow", "answer by tomorrow"],
    ["2026-10-26", "Monday", "answer by Monday"],
    ["2026-10-29", "Oct 29", "answer by Oct 29"],
    ["2026-10-19", "Oct 19", "answer was due Oct 19"],
    ["2027-01-04", "Jan 4", "answer by Jan 4"],
    ["2025-01-04", "Jan 4, 2025", "answer was due Jan 4, 2025"],
  ])("%s is %s", (day, said, answer) => {
    expect(dayText(day, NOW)).toBe(said)
    expect(answerBy(day, NOW)).toBe(answer)
  })
  test("a day that is none is shown as it came", () => {
    expect(dayText("whenever", NOW)).toBe("whenever")
  })

  test("takes the day of a moment from this device, not from UTC", () => {
    const zone = process.env["TZ"]
    process.env["TZ"] = "America/New_York"
    try {
      expect(dayOf("2030-03-02T01:00:00.000Z")).toBe("2030-03-01")
      expect(dayOf("2030-03-02T05:00:00.000Z")).toBe("2030-03-02")
      expect(dayOf("2030-03-02")).toBe("2030-03-02")
      expect(dayOf("whenever it is")).toBe("whenever it is")
    } finally {
      if (zone === undefined) delete process.env["TZ"]
      else process.env["TZ"] = zone
    }
  })
  test("an archive says exactly how many it takes", () => {
    expect(archiveLabel(18, 18)).toBe("Archive 18")
    expect(archiveLabel(50, 1212)).toBe("Archive 50 of 1,212")
  })
})

describe("what the gate holds against what is on screen", () => {
  const shown = messageOnScreen("mail", KAI, "Yes", "Gmail")
  const base = replyIntent("Yes")
  if (base.kind !== "email.reply") throw new Error("fixture")
  const holds = (args: object) =>
    messageIn(waits({ ...base, args: { ...base.args, ...args } }))

  test("the same person and text, whatever the case of the address", () => {
    const held = holds({ to: [KAI.toUpperCase()] })
    expect(held && differenceOf(shown, held)).toBeNull()
  })
  test.each([
    ["another person", { to: ["other@example.invalid"] }, "recipient"],
    ["one more person", { to: [KAI, "other@example.invalid"] }, "recipient"],
    ["a copy", { cc: ["other@example.invalid"] }, "recipient"],
    ["a reply to all", { replyAll: true }, "recipient"],
    ["another text", { body: "Yes." }, "text"],
  ])("%s is a difference", (_what, args, difference) => {
    const held = holds(args)
    expect(held && differenceOf(shown, held)).toBe(difference)
  })
  test("another account, or anything Send did not ask for, is a difference", () => {
    const other = messageIn(waits({ ...base, connector: "proton-mail" }))
    expect(other && differenceOf(shown, other)).toBe("account")
    const marked = messageIn(waits({ ...base, sensitivity: "sensitive" }))
    expect(marked && differenceOf(shown, marked)).toBe("other")
    // An account the list does not name was never on screen.
    const plainly = holds({})
    const unnamed = messageOnScreen("mail", KAI, "Yes", null)
    expect(plainly && differenceOf(unnamed, plainly)).toBe("account")
  })
  test("one read before is compared in every part, its conversation too", () => {
    const before = holds({})
    const same = holds({})
    const moved = holds({ messageId: "m-2" })
    expect(before && same && differenceOf(before, same)).toBeNull()
    expect(before && moved && differenceOf(before, moved)).toBe("other")
  })
  test("the account is the one the mail came to", () => {
    const { accounts } = mailList
    expect(sendsFrom(waiterOf(kai, new Map()), accounts)).toBe("Gmail")
    expect(
      sendsFrom({ channel: "mail", account: "else@example.invalid" }, accounts)
    ).toBeNull()
    expect(sendsFrom(waiterOf(text, new Map()), accounts)).toBeNull()
    expect(
      sendsFrom({ channel: "mail", account: "p@example.invalid" }, [
        {
          id: "p@example.invalid",
          label: "P",
          source: "proton",
          unreadKnown: true,
        },
      ])
    ).toBe("Proton Mail")
  })
  test("a draft with that text is not a reply, and its blind copies count as people", () => {
    const draft = draftIntent("Yes")
    if (draft.kind !== "email.draft") throw new Error("fixture")
    const held = messageIn(
      waits({ ...draft, args: { ...draft.args, bcc: ["b@example.invalid"] } })
    )
    expect(held && differenceOf(shown, held)).toBe("kind")
    expect(held && recipients(held)).toBe(`${KAI}, b@example.invalid`)
  })
  test("a text to that number", () => {
    const held = messageIn(waits(textIntent("Yes")))
    expect(
      held && differenceOf(messageOnScreen("text", TEXT, "Yes", null), held)
    ).toBeNull()
    expect(waiterOf(text, new Map()).address).toBe(TEXT)
  })
  test("everyone on the message is named as such", () => {
    const held = holds({ replyAll: true })
    expect(held && recipients(held)).toBe(`${KAI} and everyone on the message`)
  })
  test("anything else cannot be read as a reply", () => {
    expect(messageIn(waits(base, { payload: "{" }))).toBeNull()
    expect(messageIn(waits(base, { payload: "{}" }))).toBeNull()
    expect(messageIn(waits(base, { kind: "email.send" }))).toBeNull()
    expect(
      messageIn(waits({ kind: "email.archive", args: { messageIds: ["m"] } }))
    ).toBeNull()
  })
})

const live = (
  state: CoreApiMailLiveIntent["state"],
  over: Partial<CoreApiMailLiveIntent> = {}
): CoreApiMailLiveIntent => ({
  intentId: "i-1",
  kind: "email.reply",
  tier: "approval",
  state,
  ...over,
})
const done = (end: End, over: Partial<Done> = {}): Done => ({
  step: "done",
  intentId: "i-1",
  kind: "email.reply",
  end,
  to: KAI,
  ...over,
})
const held: Phase = {
  step: "held",
  intentId: "i-1",
  kind: "email.reply",
  held: null,
  note: "why",
}

describe("where a reply stands", () => {
  const steps = (local: Phase, told: CoreApiMailLiveIntent | null) =>
    phaseNow({ phase: local, reread: true }, told)

  test("with nothing done here, what core says", () => {
    expect(phaseNow(undefined, null)).toEqual(WRITE)
    expect(phaseNow(undefined, live("pending"))).toMatchObject({
      step: "held",
      intentId: "i-1",
    })
    expect(phaseNow(undefined, live("rejected"))).toEqual(WRITE)
    expect(phaseNow(undefined, live("approved"))).toMatchObject({
      end: "unconfirmed",
    })
    expect(phaseNow(undefined, live("executed"))).toMatchObject({ end: "sent" })
    expect(
      phaseNow(undefined, live("executed", { kind: "email.draft" }))
    ).toMatchObject({ end: "saved" })
  })
  test("a list read before the step says nothing against it", () => {
    const sent = done("sent")
    expect(phaseNow({ phase: sent, reread: false }, live("pending"))).toBe(sent)
  })
  test("one read after it does not take back what is over", () => {
    const sent = done("sent")
    // Asked while the reply was still waiting, or the gate was too slow to say.
    expect(steps(sent, live("pending"))).toBe(sent)
    expect(steps(sent, null)).toBe(sent)
    const discarded: Phase = { ...WRITE, over: "i-1" }
    expect(steps(discarded, live("pending"))).toBe(discarded)
    const working: Phase = { step: "working", label: "…", held: null }
    expect(steps(working, live("executed"))).toBe(working)
  })
  test("but says how one ended that was not confirmed, or was decided elsewhere", () => {
    expect(steps(done("unconfirmed"), live("executed"))).toMatchObject({
      end: "sent",
    })
    expect(steps(held, live("executed"))).toMatchObject({ end: "sent" })
    expect(steps(held, live("pending"))).toBe(held)
  })
  test("and brings another reply than the one here", () => {
    expect(
      steps(done("sent"), live("pending", { intentId: "i-2" }))
    ).toMatchObject({ step: "held", intentId: "i-2" })
    expect(
      steps({ step: "write", note: "Can't reach eido." }, live("pending"))
    ).toMatchObject({ step: "held", intentId: "i-1" })
  })
  test("a saved draft that is gone leaves room for another reply", () => {
    expect(steps(done("saved"), null)).toEqual(WRITE)
  })
})

describe("what is said of a reply", () => {
  test.each([
    ["executed", "sent"],
    ["refused", "refused"],
    ["failed", "failed"],
    ["unknown", "unknown"],
    ["running", "unconfirmed"],
    [undefined, "unconfirmed"],
  ] as const)("execution %s ends as %s", (execution, end) => {
    expect(endOf("email.reply", execution)).toBe(end)
  })
  test("a saved draft was never sent", () => {
    expect(endOf("email.draft", "executed")).toBe("saved")
    expect(endText(done("failed", { kind: "email.draft" }))).toBe(
      "This failed. Nothing was saved."
    )
  })
  test("only a sent one is solid, and one that did not run is stopped", () => {
    const ends: End[] = [
      "sent",
      "saved",
      "refused",
      "failed",
      "unknown",
      "unconfirmed",
    ]
    expect(ends.map((end) => markOf(done(end)))).toEqual([
      "so",
      "waits",
      "stopped",
      "stopped",
      "waits",
      "waits",
    ])
    expect(ends.map((end) => phaseWord(done(end)))).toEqual([
      "sent",
      "draft saved",
      "not sent",
      "not sent",
      "not confirmed",
      "not confirmed",
    ])
    expect(phaseWord(WRITE)).toBeNull()
    expect(phaseWord(held)).toBe("waits for your OK")
  })
  test("an approval that did not happen", () => {
    const nothing = "Nothing was sent."
    expect(approvalText("cancelled", nothing)).toBe(
      "Cancelled. Nothing was sent."
    )
    expect(approvalText("payload_changed", nothing)).toBe(
      "This does not match what eido stored. Nothing was sent."
    )
    expect(approvalText("not_found", nothing)).toBe(
      "eido did not accept this. Nothing was sent."
    )
    // The signature may have arrived: nothing is claimed.
    expect(approvalText("network", nothing)).not.toContain(nothing)
  })
  test.each([
    ["unreachable", "sent", "Can't reach eido. Nothing was sent. Try again."],
    ["unreachable", "saved", "Can't reach eido. Try again."],
    [
      "gate_unavailable",
      "sent",
      "eido does not answer. Nothing was sent. Try again.",
    ],
    ["no_draft", "sent", "eido did not accept this. Nothing was sent."],
    ["connector_paused", "saved", "This account is paused. Nothing was saved."],
    ["busy", "sent", "Too many at once. Nothing was sent. Try again later."],
    ["not_found", "archived", "This is no longer open. Nothing was archived."],
    [
      "forbidden",
      "changed",
      "You do not have access to this. Nothing was changed.",
    ],
    ["invalid", "sent", "That did not work. Nothing was sent."],
  ] as const)("core's %s for something not %s", (reason, undone, line) => {
    expect(refusalText(reason, undone)).toBe(line)
  })
})

describe("the ledger's side", () => {
  const row = reply(1, {
    action: "Waiting on Boatyard: Quote for the keel",
    source: { documentId: "a".repeat(64), span: { start: 0, end: 1 } },
  })
  test("what the owner waits for, from the mail or from core's line", () => {
    expect(
      owingSubject({ ...row, source: { ...row.source, title: "The keel" } })
    ).toBe("The keel")
    expect(owingSubject(row)).toBe("Quote for the keel")
    expect(owingSubject({ ...row, action: "Waiting on Boatyard: " })).toBe(
      "Waiting on Boatyard:"
    )
    expect(owingSubject({ ...row, action: "Ask again" })).toBe("Ask again")
  })
  test("only paused mail accounts are named", () => {
    const paused = { ...gmail, enabled: false }
    expect(pausedMail([gmail, { ...paused, name: "drive" }])).toBeNull()
    expect(
      pausedMail([paused, { ...gmail, name: "proton-mail", health: "open" }])
    ).toBe("Gmail and Proton Mail paused: newer mail is missing.")
  })
  test.each([
    ["not_found", "This conversation is gone."],
    ["unauthenticated", "Sign in again to change this."],
    ["forbidden", "You do not have access to change this."],
    ["network", "Connection lost. Try again."],
    ["internal", "eido could not save this. Try again."],
  ] as const)("a Done that fails with %s says why", (reason, line) => {
    expect(closingFailure(reason)).toBe(line)
  })
})
