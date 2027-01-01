import { ACCESS_AREAS, KIND_ACCESS } from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import { editIntent, intentHistory, propose } from "./intents"
import type { ProposeInput } from "./intents"
import type { IntentKind } from "./policy"
import {
  ALLOWED_ROOT,
  CALENDAR_OPS,
  FILE_OPS,
  MAIL_OPS,
  THINGS_OPS,
  manifest,
  sample,
  setup,
  signedAccess,
  signedFileRoots,
} from "./test-fixtures"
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

/** Every kind that can run by itself, with the party the owner's rules can let do it. */
const RUNS = (Object.keys(KIND_ACCESS) as IntentKind[]).flatMap((kind) =>
  Object.entries(KIND_ACCESS[kind].unasked)
    .filter(([, how]) => how === "runs")
    .map(([party]) => ({ party, kind }))
)

/**
 * A gate whose owner lets `party` do all it can without asking, with every connector it needs. eido
 * can undo each change to Things, as its own manifest says.
 */
async function withRules(party: string): Promise<Setup> {
  current = setup([
    manifest("mail", MAIL_OPS),
    manifest("calendar", CALENDAR_OPS),
    manifest("files", FILE_OPS),
    manifest(
      "things",
      THINGS_OPS.map((operation) => ({
        ...operation,
        reversibility: "reversible",
      }))
    ),
  ])
  signedAccess(current.db, {
    lines: ACCESS_AREAS.map((area) => ({
      party,
      thing: `area:${area}`,
      act: 2 as const,
    })),
  })
  await signedFileRoots(current.db, {
    roots: [
      {
        id: ALLOWED_ROOT,
        root: {
          path: "/srv/example/notes",
          dev: "2a",
          ino: "1001",
          trashDir: "trash",
        },
      },
    ],
  })
  return current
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

  it.each(RUNS)(
    "waits, edited or not, where the owner's rules let $party do $kind without asking",
    async ({ party, kind }) => {
      const s = await withRules(party)
      const intent = sample(kind)
      expect(proposed(s, { intent, party })).toMatchObject({
        tier: "auto",
        state: "approved",
      })
      const marked = proposed(s, { intent, party, [mark]: true })
      expect(marked).toMatchObject({ tier: "approval", state: "pending" })
      let id = marked.intentId
      for (let edits = 0; edits < 2; edits++) {
        const edited = editIntent(s.db, s.policy, id, intent, "approver")
        if (!edited.ok) throw new Error(edited.code)
        expect(edited).toMatchObject({ tier: "approval", state: "pending" })
        id = edited.intentId
      }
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
