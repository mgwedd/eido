import { describe, expect, test } from "vitest"
import type { KnownAccount } from "../connectors/accounts"
import { emailConnectorChoices, isEmailKind } from "./email-connectors"

const account = (
  healthName: string,
  accountRef: string,
  label: string
): KnownAccount => ({ connector: healthName, healthName, accountRef, label })

const gmail = account("gmail", "a1", "casey@example.invalid")
const proton = account("proton-mail", "p1", "casey@proton.example.invalid")
const things = account("things", "t1", "Things")

const health = (name: string, state: "healthy" | "open") => ({
  name,
  health: state,
  consecutiveFailures: state === "open" ? 5 : 0,
})

describe("emailConnectorChoices", () => {
  test("lists the mail connectors and no other connector, by the gate's name and the account's label", () => {
    expect(emailConnectorChoices([gmail, things, proton], [])).toEqual([
      { connector: "gmail", label: "casey@example.invalid" },
      { connector: "proton-mail", label: "casey@proton.example.invalid" },
    ])
  })

  test("leaves out a connector the gate reports as disconnected", () => {
    expect(
      emailConnectorChoices(
        [gmail, proton],
        [health("proton-mail", "open"), health("gmail", "healthy")]
      )
    ).toEqual([{ connector: "gmail", label: "casey@example.invalid" }])
  })

  test("names a connector once when it has two accounts", () => {
    const second = account("gmail", "a2", "casey@work.example.invalid")
    expect(emailConnectorChoices([gmail, second], [])).toEqual([
      { connector: "gmail", label: "casey@example.invalid" },
    ])
  })

  test("is empty with no accounts", () => {
    expect(emailConnectorChoices([], [])).toEqual([])
  })
})

describe("isEmailKind", () => {
  test.each(["email.draft", "email.send"])(
    "%s is written through mail",
    (kind) => {
      expect(isEmailKind(kind)).toBe(true)
    }
  )

  test.each(["email.archive", "things.add_todo"])("%s is not", (kind) => {
    expect(isEmailKind(kind)).toBe(false)
  })
})
