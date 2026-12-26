import { afterEach, describe, expect, it } from "vitest"
import { alteredApproval, resendApproved } from "../altered-approval"
import { snapshot } from "./fake-mailbox.test-support"
import {
  approved,
  intentState,
  proposed,
  twoGroups,
  world,
} from "./sort-world.test-support"
import type { World } from "./sort-world.test-support"

// A batch that was altered after the owner signed it (ADR 0024): what they had approved can be put
// up again, as long as the gate still holds the list that says whose mail it is.

let w: World
afterEach(() => w.s.cleanup())

const payloadOf = (id: string): unknown =>
  w.db.prepare("SELECT payload_json FROM intents WHERE id = ?").get(id)?.[
    "payload_json"
  ]
const alter = (id: string): void => {
  w.db
    .prepare(
      "UPDATE intents SET payload_json = replace(payload_json, 'News', 'Else') WHERE id = ?"
    )
    .run(id)
}
/** Signed, altered, and stopped before it touched the mailbox. */
async function stopped(): Promise<{ id: string; signed: unknown }> {
  w = world(20, 10)
  const before = snapshot(w.box)
  const id = approved(w, twoGroups(20))
  const signed = payloadOf(id)
  alter(id)
  expect(await w.gate().execute(id)).toEqual({
    ok: false,
    code: "hash_mismatch",
  })
  expect(snapshot(w.box)).toBe(before)
  return { id, signed }
}

describe("a batch altered after it was approved", () => {
  it("is put up again as it was signed, takes a new signature, and clears just that", async () => {
    const { id, signed } = await stopped()
    const again = resendApproved(w.db, w.s.policy, id)
    if (!again.ok) throw new Error(again.code)
    expect(payloadOf(again.intentId)).toBe(signed)
    expect(await w.gate().execute(again.intentId)).toEqual({
      ok: false,
      code: "invalid_state",
    })
    w.approve(again.intentId)
    expect(await w.gate().execute(again.intentId)).toMatchObject({
      result: { done: 20 },
    })
  })

  it("takes the place of another that waits on the same mailbox", async () => {
    const { id } = await stopped()
    const waiting = proposed(w, twoGroups(20, 4))
    expect(resendApproved(w.db, w.s.policy, id)).toMatchObject({ ok: true })
    expect(intentState(w, waiting)).toBe("rejected")
  })

  /** Put up again as it was signed, signed anew, and then asked for once more. */
  function askedAgain(again: string): string {
    const id = proposed(w, twoGroups(20))
    expect(id).not.toBe(again)
    expect(payloadOf(id)).toBe(payloadOf(again))
    return id
  }

  it("is let go for good when the owner asked for the same again before it began", async () => {
    const { id } = await stopped()
    const before = snapshot(w.box)
    const again = resendApproved(w.db, w.s.policy, id)
    if (!again.ok) throw new Error(again.code)
    w.approve(again.intentId)
    const second = askedAgain(again.intentId)
    const gate = w.gate()
    expect(await gate.execute(again.intentId)).toEqual({
      ok: false,
      code: "already_again",
    })
    expect(snapshot(w.box)).toBe(before)
    expect(intentState(w, again.intentId)).toBe("failed")
    expect(gate.status(again.intentId)).toMatchObject({
      status: { state: "failed", endedBy: "again" },
    })
    w.approve(second)
    expect(await gate.execute(second)).toMatchObject({ result: { done: 20 } })
  })

  it("goes on to its end when the owner asks for the same again while it runs", async () => {
    const { id } = await stopped()
    const again = resendApproved(w.db, w.s.policy, id)
    if (!again.ok) throw new Error(again.code)
    w.approve(again.intentId)
    let second: string | undefined
    w.box.at = (step) => {
      if (step === "apply") second ??= askedAgain(again.intentId)
    }
    expect(await w.gate().execute(again.intentId)).toMatchObject({
      ok: true,
      result: { done: 20, skipped: {} },
    })
    expect(second).toBeDefined()
  })

  it.each([
    ["is gone", "DELETE FROM mail_sort_lists"],
    [
      "names other mail",
      `UPDATE mail_sort_lists SET list_json = replace(list_json, '"m9"', '"m99"')`,
    ],
  ])("cannot be put up again when its list %s", async (_name, change) => {
    const { id } = await stopped()
    w.db.exec(change)
    expect(resendApproved(w.db, w.s.policy, id)).toEqual({
      ok: false,
      code: "invalid_payload",
    })
  })

  it("is not offered again once it had begun", async () => {
    w = world(20, 10)
    const id = approved(w, twoGroups(20))
    w.box.at = (step) => {
      if (step === "apply") alter(id)
    }
    expect(await w.gate().execute(id)).toEqual({
      ok: false,
      code: "hash_mismatch",
    })
    expect(alteredApproval(w.db, id)).toMatchObject({ resend: "may_have_run" })
    expect(resendApproved(w.db, w.s.policy, id)).toEqual({
      ok: false,
      code: "may_have_run",
    })
  })
})
