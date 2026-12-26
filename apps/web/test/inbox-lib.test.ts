import type { MailSortChange } from "@eido/schemas"
import { describe, expect, test } from "vitest"
import {
  coversExactly,
  readSort,
  sameApprovals,
  sortApproval,
  waitingApproval,
  type SortApproval,
} from "../lib/inbox/approval"
import { applyUpdate, differences, included } from "../lib/inbox/catch-up"
import {
  nameProblem,
  sameChange,
  withFolder,
  withLabel,
  withPlace,
} from "../lib/inbox/change"
import {
  bothGroups,
  inbox,
  newsletters,
  people,
  receipts,
  sortPayload,
  sortStatus,
  sortedInbox,
} from "./fixtures/inbox"

describe("the change of a group", () => {
  const labelled: MailSortChange = {
    to: "folder",
    folder: "Trips",
    label: "Travel",
    read: true,
  }

  test("leaving a folder takes its name away: the gate refuses one that goes nowhere", () => {
    expect(withPlace(labelled, "archive")).toEqual({
      to: "archive",
      label: "Travel",
      read: true,
    })
  })

  test("a folder and a label are set and taken off on their own", () => {
    expect(withFolder({ to: "archive", read: false }, "Trips")).toEqual({
      to: "folder",
      folder: "Trips",
      read: false,
    })
    expect(withLabel(labelled, undefined)).toEqual({
      to: "folder",
      folder: "Trips",
      read: true,
    })
    expect(withLabel(labelled, "Bills")).toEqual({
      ...labelled,
      label: "Bills",
    })
  })

  test("two changes are the same whatever the order of their fields", () => {
    expect(
      sameChange(
        { read: true, label: "Travel", to: "archive" },
        { to: "archive", read: true, label: "Travel" }
      )
    ).toBe(true)
    expect(
      sameChange({ to: "archive", read: true }, { to: "archive", read: false })
    ).toBe(false)
  })

  test.each([
    ["  ", "Type a name"],
    ["a".repeat(101), "Use a shorter name"],
    ["Work/2026", "Leave out the /"],
    ["Bills\u0007", "Use letters and numbers"],
    [" TRASH ", "That name is taken by your mail"],
  ])("%j is no name for a label", (name, why) => {
    expect(nameProblem(name)).toBe(why)
  })

  test("other names are fine, in any script", () => {
    expect([nameProblem("Bills 2026"), nameProblem("Reçus")]).toEqual([
      undefined,
      undefined,
    ])
  })
})

describe("applyUpdate", () => {
  test("a group takes its new name, state and change; the others stay", () => {
    const change: MailSortChange = { to: "archive", read: false }
    const { groups } = applyUpdate(sortedInbox, {
      group: { id: "receipts", name: "Bills", on: false, change },
    })
    expect(groups[1]).toEqual({ ...receipts, name: "Bills", on: false, change })
    expect(groups[0]).toBe(newsletters)
  })

  test("a kept sender takes its messages out of the group", () => {
    const { groups } = applyUpdate(sortedInbox, {
      sender: { address: "weekly@trailnews.example.com", to: null },
    })
    expect(groups[0]).toMatchObject({ count: 2_420, senderCount: 311 })
    expect(groups[0]?.senders.map(({ address }) => address)).not.toContain(
      "weekly@trailnews.example.com"
    )
    expect(groups[1]).toBe(receipts)
  })

  test("a moved sender brings them to the other group", () => {
    const { groups } = applyUpdate(sortedInbox, {
      sender: { address: "robin@orchard.example.org", to: "receipts" },
    })
    expect(groups[1]).toMatchObject({ count: 2_314, senderCount: 2 })
    expect(groups[2]?.count).toBe(0)
  })

  test("a sender that is not on screen changes nothing before core answers", () => {
    expect(
      applyUpdate(sortedInbox, {
        sender: { address: "far@down.example.org", to: null },
      })
    ).toEqual(sortedInbox)
    expect(applyUpdate(sortedInbox, {})).toBe(sortedInbox)
  })
})

test("included leaves out what is off or empty", () => {
  expect(
    included([newsletters, { ...receipts, count: 0 }, people]).map(
      ({ id }) => id
    )
  ).toEqual(["newsletters"])
})

test("differences names what changed in what Clear covers, and nothing else", () => {
  const now = inbox({
    groups: [
      { ...newsletters, count: 2_931 },
      { ...receipts, change: { to: "archive", read: true } },
      { ...people, count: 500 },
    ],
  })
  expect(differences(sortedInbox, now)).toEqual([
    "“Newsletters”: 2,931, was 2,900",
    "“Receipts”: now Archive, mark read",
  ])
  expect(
    differences(
      sortedInbox,
      inbox({ groups: [newsletters, { ...people, on: true }] })
    )
  ).toEqual(["“Receipts”: no longer included", "“People”: 402, new"])
  expect(differences(sortedInbox, sortedInbox)).toEqual([])
})

describe("what an approval says", () => {
  test("is read from the signed payload", () => {
    expect(
      sortApproval({ intentId: "s", payload: sortPayload(bothGroups) })
    ).toEqual({
      intentId: "s",
      connector: "proton-mail",
      count: 4_812,
      groups: bothGroups,
    })
  })

  test.each([
    ["not JSON", "{"],
    ["another kind", JSON.stringify({ kind: "email.send", args: {} })],
    [
      "counts that do not add up",
      sortPayload(bothGroups, "proton-mail", 4_813),
    ],
  ])("%s cannot be read, so it cannot be approved", (_, payload) => {
    expect(readSort(payload)).toBeUndefined()
    expect(sortApproval({ intentId: "s", payload })).toBeUndefined()
  })

  const part = (
    intentId: string,
    connector: string,
    counts: readonly [number, number]
  ): SortApproval => ({
    intentId,
    connector,
    count: counts[0] + counts[1],
    groups: bothGroups.map((group, index) => ({
      ...group,
      count: counts[index === 0 ? 0 : 1],
    })),
  })
  const proton = part("a", "proton-mail", [2_000, 1_000])
  const gmail = part("b", "gmail", [900, 912])

  test("two accounts together cover the groups on screen", () => {
    expect(coversExactly([proton, gmail], [newsletters, receipts])).toBe(true)
  })

  test("two groups that read the same are added up", () => {
    const [group] = bothGroups
    if (group === undefined) throw new Error("no group")
    const split = [
      { ...group, count: 5 },
      { ...group, count: 10 },
    ]
    expect(
      coversExactly([{ ...proton, groups: split }], [...split].reverse())
    ).toBe(true)
  })

  test.each<[string, SortApproval[]]>([
    ["one message more", [proton, part("b", "gmail", [901, 912])]],
    ["a missing account", [proton]],
    [
      "another change",
      [
        proton,
        {
          ...gmail,
          groups: gmail.groups.map((group) => ({
            ...group,
            change: { to: "folder", folder: "Elsewhere", read: true },
          })),
        },
      ],
    ],
    [
      "another name",
      [
        proton,
        {
          ...gmail,
          groups: gmail.groups.map((group) => ({ ...group, name: "Other" })),
        },
      ],
    ],
  ])("%s is not what is on screen", (_, approvals) => {
    expect(coversExactly(approvals, [newsletters, receipts])).toBe(false)
  })

  test("a second try must be the same approvals, account by account", () => {
    expect(sameApprovals([gmail, proton], [proton, gmail])).toBe(true)
    expect(sameApprovals([proton], [proton, gmail])).toBe(false)
    expect(sameApprovals([{ ...proton, connector: "gmail" }], [proton])).toBe(
      false
    )
    expect(
      sameApprovals([part("a", "proton-mail", [2_001, 999])], [proton])
    ).toBe(false)
  })

  test("a batch that waits in the gate reads the same as its payload", () => {
    expect(waitingApproval(sortStatus("s"))).toEqual(
      sortApproval({ intentId: "s", payload: sortPayload(bothGroups) })
    )
  })
})
