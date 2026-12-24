import { afterEach, describe, expect, it } from "vitest"
import { editIntent, intentHistory, propose } from "./intents"
import type { ProposeInput } from "./intents"
import { sample, setup } from "./test-fixtures"
import type { Setup } from "./test-fixtures"

// Nothing the owner said aloud runs by itself, and nothing proposed with `waits`: whatever their
// permissions give the kind, it waits.

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})
const fresh = () => (current = setup())

function proposed(s: Setup, input: Omit<ProposeInput, "origin">) {
  const result = propose(s.db, s.policy, { ...input, origin: "reactive" })
  if (!result.ok) throw new Error(result.code)
  return result
}

const KINDS = ["calendar.delete", "email.archive", "things.add_todo"] as const

describe.each(["spoken", "waits"] as const)("a %s proposal", (mark) => {
  it.each(KINDS)(
    "waits for the owner although %s runs by itself without the mark",
    (kind) => {
      const s = fresh()
      const intent = sample(kind)
      expect(proposed(s, { intent })).toMatchObject({
        tier: "auto",
        state: "approved",
      })
      const marked = proposed(s, { intent, [mark]: true })
      expect(marked).toMatchObject({ tier: "approval", state: "pending" })
      expect(
        intentHistory(s.db, marked.intentId).map((entry) => [
          entry.to,
          entry.reason,
        ])
      ).toEqual([
        ["proposed", mark],
        ["pending", undefined],
      ])
    }
  )

  it("still waits after the owner edits it, and edits it again", () => {
    const s = fresh()
    let id = proposed(s, {
      intent: sample("calendar.create", { guests: [] }),
      [mark]: true,
    }).intentId
    for (const title of ["Lunch", "Late lunch"]) {
      const edited = editIntent(
        s.db,
        s.policy,
        id,
        sample("calendar.create", { guests: [], title }),
        "approver"
      )
      if (!edited.ok) throw new Error(edited.code)
      expect(edited).toMatchObject({ tier: "approval", state: "pending" })
      id = edited.intentId
    }
  })

  it("does not lift what policy forbids", () => {
    const s = fresh()
    expect(
      propose(s.db, s.policy, {
        intent: sample("file.delete", { root: "secrets" }),
        origin: "reactive",
        [mark]: true,
      })
    ).toMatchObject({ ok: false, code: "forbidden" })
  })
})
