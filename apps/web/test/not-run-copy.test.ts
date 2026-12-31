import { describe, expect, test } from "vitest"

import { notRunCopy } from "../lib/not-run-copy"

const refused = (code: string, connector = "gmail") =>
  notRunCopy({
    kind: "email.send",
    party: "eido",
    connector,
    outcome: "refused",
    code,
  })
const failed = (code: string, connector = "gmail") =>
  notRunCopy({
    kind: "email.send",
    party: "eido",
    connector,
    outcome: "failed",
    code,
  })

describe("notRunCopy", () => {
  test("a write that was never started was not refused", () => {
    expect(refused("not_started")).toEqual({
      label: "Approved, but it never ran",
      text: "Approved, but it never ran. Nothing was sent. Retry to run it now.",
      canSettle: false,
    })
  })

  test("a signed-out Mac says to sign in and retry", () => {
    expect(refused("session_unavailable", "things").text).toBe(
      "Your Mac was signed out, so nothing was sent. Sign in, then retry."
    )
  })

  test("a connector that was off is named and leads to the connections", () => {
    expect(refused("connector_unavailable")).toMatchObject({
      text: "Gmail was off or paused, so nothing was sent. Check it under Connections, then retry.",
      link: { href: "/?open=connections", label: "Connections" },
    })
  })

  test("a folder or a conversation that is not allowed leads to where it is", () => {
    expect(refused("root_not_allowed").link?.href).toBe("/?open=folders")
    expect(failed("conversation_not_allowed").link?.href).toBe(
      "/?open=messages"
    )
  })

  test("one that lapsed after it was approved says why, in the words every screen uses", () => {
    expect(failed("lapsed_moved_on")).toEqual({
      label: "Lapsed before it ran",
      text: "Lapsed. The conversation moved on. Nothing was done.",
      canSettle: false,
    })
  })

  test("says in a few words how it ended", () => {
    for (const code of [
      "closed",
      "asks_now",
      "root_not_allowed",
      "missing_approval",
    ])
      expect(refused(code).label).toBe("Not allowed to run")
    // Merely off, signed out or not set up: nothing forbade it.
    for (const code of [
      "connector_unavailable",
      "connector_misconfigured",
      "session_unavailable",
      "file_helper_unavailable",
      "some_new_code",
    ])
      expect(refused(code).label).toBe("Did not run")
    expect(failed("some_new_code").label).toBe("Did not go through")
    expect(failed("hash_mismatch").label).toBe("Blocked, it had been altered")
  })

  test("an upstream error does not claim nothing happened", () => {
    expect(failed("upstream_error").text).toBe(
      "Gmail did not confirm it. Check there before you ask again."
    )
    expect(failed("upstream_error").text).not.toMatch(/nothing/i)
  })

  test("a code with no words of its own still gives a step, and is not printed", () => {
    expect(refused("some_new_code").text).toBe(
      "eido would not run it. Nothing was sent. Retry, or ask for it again."
    )
    expect(
      notRunCopy({
        kind: "file.move",
        party: "eido",
        connector: "files",
        outcome: "failed",
        code: "file_io",
      }).text
    ).toBe("It did not go through. Check the folder before you ask again.")
    expect(failed("constructor").text).toBe(
      "It did not go through. Check Gmail before you ask again."
    )
  })

  test("an unknown outcome asks the owner, except where the gate takes no answer", () => {
    const unknown = (code: string) =>
      notRunCopy({
        kind: "calendar.create",
        party: "eido",
        outcome: "unknown",
        code,
      })
    for (const code of ["outcome_unknown", "outcome_unresolved"])
      expect(unknown(code)).toEqual({
        label: "May not have gone through",
        text: "eido can't tell whether this went through. Check the app it was for, then say which. eido won't send it again.",
        canSettle: true,
      })
    expect(unknown("changed_during_execution").canSettle).toBe(false)
  })

  test.each(["email.send", "email.reply", "email.forward"])(
    "%s with an unknown outcome sends the owner to Sent before they try again",
    (kind) => {
      expect(
        notRunCopy({
          kind,
          party: "eido",
          connector: "gmail",
          outcome: "unknown",
          code: "outcome_unknown",
        })
      ).toEqual({
        label: "May not have gone through",
        text: "eido can't tell whether this email was sent. Look in Sent in Gmail before you try again, then say which. eido won't send it again.",
        canSettle: true,
      })
    }
  )

  test("an email the gate could not record points at Sent too", () => {
    expect(
      notRunCopy({
        kind: "email.send",
        party: "eido",
        connector: "gmail",
        outcome: "unknown",
        code: "changed_during_execution",
      }).text
    ).toBe(
      "This may have gone through, but eido could not record it. Check Sent in Gmail. eido won't send it again."
    )
  })

  test("an id that several emails share says that none was moved", () => {
    expect(failed("message_id_shared").text).toContain("Nothing changed.")
  })

  test("an email that would read otherwise than approved says nothing was sent", () => {
    expect(failed("not_as_written").text).toBe(
      "The email would not have read the way you approved it, so nothing was sent. Ask for it again in plainer words."
    )
  })

  test("a sending account that changed says nothing was sent", () => {
    expect(failed("sender_changed").text).toBe(
      "The account it sends from changed since you approved it, so nothing was sent. Ask for it again."
    )
  })
})

describe("a change the owner's own rule stopped", () => {
  const closed = (kind: string, party: string, code = "closed") =>
    notRunCopy({ kind, party, connector: "gmail", outcome: "failed", code })

  test("says who stopped it and links to that rule", () => {
    expect(closed("things.update_todo", "claude")).toMatchObject({
      text: "Not done. You closed this while it waited.",
      link: {
        href: "/?open=access&thing=area%3Atodos&party=claude",
        label: "See the rule",
      },
    })
    expect(closed("email.send", "claude", "asks_now").link?.href).toBe(
      "/?open=access&thing=area%3Aemail&party=claude"
    )
  })

  test("the rule is the one of whoever asked, also for a kind another party may ask for", () => {
    expect(closed("email.send", "eido").link?.href).toBe(
      "/?open=access&thing=area%3Aemail&party=eido"
    )
  })

  test("a kind this version does not know leads to all the rules", () => {
    expect(closed("lights.dim", "claude").link).toEqual({
      href: "/?open=access",
      label: "Who gets what",
    })
  })
})

describe("the gate's codes", () => {
  // What `executor.ts`, its writers and `messages/refusal.ts` leave on an approved write.
  test.each([
    "closed",
    "asks_now",
    "already_again",
    "restored",
    "session_unavailable",
    "connector_unavailable",
    "connector_misconfigured",
    "unknown_writer",
    "file_helper_unavailable",
    "root_not_allowed",
    "missing_approval",
    "invalid_restore_source",
    "hash_mismatch",
    "item_changed",
    "old_text_not_kept",
    "event_changed",
    "bad_recipient",
    "automation_denied",
    "unknown_script",
    "unknown_op",
    "invalid_request",
    "conversation_not_allowed",
    "conversation_not_found",
    "conversation_not_direct",
    "participants_changed",
    "service_changed",
    "undelivered",
    "upstream_error",
    "file_exists",
    "file_not_found",
    "file_content_changed",
    "file_root_changed",
    "file_root_not_approved",
  ])("%s has its own words and never shows as a code", (code) => {
    const { text } = failed(code)
    expect(text).not.toBe(failed("some_new_code").text)
    expect(text).not.toContain("_")
  })
})
