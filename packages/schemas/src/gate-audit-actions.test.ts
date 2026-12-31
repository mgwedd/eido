import { describe, expect, test } from "vitest"

import {
  GATE_AUDIT_READ_ACTIONS,
  gateAuditActionLabel,
} from "./gate-audit-actions"

describe("gateAuditActionLabel", () => {
  test.each([
    ["execute", "Did what was approved or allowed"],
    ["intent.proposed", "Suggested a change"],
    ["connector.disabled_auth_failed", "Turned off: sign-in stopped working"],
    ["things.read.lists", "Read Things lists"],
    ["mail.read.state", "Checked Proton Mail for new mail"],
    ["mail.read.flags", "Read the unread marks in Proton Mail"],
    ["egress_allowed", "Fetched data from a connected service"],
    ["audit.access.document_open", "Viewed document"],
    ["update.approved", "You approved an update of eido"],
    [
      "update.went_back",
      "An update of eido did not start, so eido went back to the version before it",
    ],
    ["outage.mac_asleep", "eido was away while the Mac was asleep"],
  ])("says what %s means", (action, label) => {
    expect(gateAuditActionLabel(action)).toBe(label)
  })

  test.each([
    [
      "things.read.lists.failed.automation_denied",
      "Couldn't read Things lists: the Mac does not allow it",
    ],
    [
      "messages.read.present.refused.connector_disabled",
      "Couldn't check which texts are still in Messages: the connector is turned off",
    ],
    ["mail.read.folders.refused", "Couldn't read Proton Mail folders"],
    ["things.read.items.not_found", "Looked for a to-do in Things, not found"],
    ["drive.read.failed.unreadable", "Couldn't read a file in Proton Drive"],
    [
      "undo.refused.item_changed",
      "Not undone: the item changed in Things since eido changed it",
    ],
    [
      "undo.refused.item_unreadable",
      "Not undone: eido could not read the item in Things",
    ],
    [
      "execute.failed.old_text_not_kept",
      "Did not work: what stood there could not be kept for Undo",
    ],
    ["execute.failed.upstream_error", "Did not work"],
    [
      "routine.refused.account",
      "A step of a routine did not run: there is no account it can send from",
    ],
    [
      "routine.refused.stopped",
      "A step of a routine did not run: you changed or stopped the routine",
    ],
    [
      "routine.refused.passed",
      "A step of a routine did not run: its time had passed",
    ],
    ["routine.refused.failed", "A step of a routine did not run"],
    ["execute.failed.mailbox_refused", "Did not work: the mailbox refused it"],
    ["egress_allowed.failed.503", "A connected service answered with an error"],
  ])("says that %s did not work, and why when it can", (action, label) => {
    expect(gateAuditActionLabel(action)).toBe(label)
  })

  test("takes the closest family, not the shorter one it also starts with", () => {
    expect(gateAuditActionLabel("assistant.tool_call.withheld.sensitive")).toBe(
      "Kept something private from Claude"
    )
    expect(gateAuditActionLabel("assistant.looked.changes")).toBe(
      "Claude asked what changed since it last looked"
    )
    expect(gateAuditActionLabel("assistant.tool_call.something_new")).toBe(
      "Claude asked for something"
    )
  })

  test.each([
    ["push.sent.201", "Sent a notification about approvals waiting"],
    [
      "push.execution_failed.error",
      "Couldn't send a notification about a change that did not run",
    ],
    [
      "push.apns_recovery_unavailable",
      "Couldn't send a notification about account recovery",
    ],
    [
      "push.routine_not_run_sent.201",
      "Sent a notification about a routine that did not run",
    ],
    [
      "push.apns_routine_result_failed.500",
      "Couldn't send a notification about a routine that has something to show",
    ],
    ["push.apns_registered", "Notifications were turned on for the app"],
  ])("tells the notification %s apart", (action, label) => {
    expect(gateAuditActionLabel(action)).toBe(label)
  })

  test("has no words for an action it does not know", () => {
    for (const action of [
      "things.read.trash",
      "things.read.trash.failed.busy",
      "push.other_sent.201",
      "push.sent_later",
      "toString",
      "",
    ])
      expect(gateAuditActionLabel(action), action).toBeUndefined()
  })
})

test("nothing that was refused, failed or changed counts as a read", () => {
  expect(
    GATE_AUDIT_READ_ACTIONS.filter((action) =>
      /fail|refus|alert|denied|changed|disabled|execute|undo|session|credential/.test(
        action
      )
    )
  ).toEqual([])
})
