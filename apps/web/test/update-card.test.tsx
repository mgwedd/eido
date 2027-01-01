// @vitest-environment happy-dom
import { beforeEach, expect, test, vi } from "vitest"
import type { StackUpdate } from "@eido/schemas"
import UpdateCard from "@/components/update/update-card"
import { updateFollowed } from "@/lib/update/watch"
import {
  json,
  offline,
  refusal,
  stubGate,
  cardPerTest,
  type Table,
} from "./card-harness"
import { FAKE_ASSERTION, FakeCredential, stubPasskey } from "./admin-webauthn"
import { last, NEWER, offer, run, setup, told, update } from "./fixtures/setup"

vi.mock("next/navigation", () => ({ usePathname: () => "/" }))

const card = cardPerTest()
const replace = vi.fn<(url: string | URL) => void>()
beforeEach(() => {
  replace.mockReset()
  vi.spyOn(window.location, "replace").mockImplementation(replace)
})

const open = async (table: Table, size: "card" | "full" = "card") => {
  const gate = stubGate(table)
  await card.render(<UpdateCard params={{}} size={size} />)
  return gate
}
/** Presses Install and waits for what it comes to; the page hashes in between. */
const install = async () => {
  await card.press("Install with passkey")
  await card.until(
    () => card.button("Waiting for your passkey…") === undefined,
    "installing never ended"
  )
}
const status = () => card.box().querySelector('[role="status"]')?.textContent
const title = () => card.box().querySelector("h3")?.textContent
const AWAY =
  "eido is away for a momentIt restarts during an update, for about a minute. This page comes back by itself."

// The payload of `offer()`, its hash and its challenge, from Python's hashlib over the same bytes.
const payload = `{"action":"update.install","commit":"${NEWER}","expiresAt":"2099-01-01T00:00:00.000Z","from":"${"a".repeat(40)}","offer":"${"O".repeat(43)}"}`
const prepared = {
  id: "ctl-9",
  purpose: "policy.set",
  target: "stack_update:install",
  payload,
  payloadHash:
    "a347663bd9de5df20aef96efa4f4ffd1e963b1755be6f1b0a957767d2be8517b",
  nonce: "N".repeat(43),
  challenge: "K1PJ3KJpSQevqp-WAU-nghaG4zdtux-muPNyd8rKzJI",
}

const offered = (over: Parameters<typeof offer>[0] = {}): StackUpdate =>
  update({ offer: offer(over), lookedAt: "2026-12-24T08:00:00.000Z" })

test("shows what is new by kind, the smaller changes folded, and what has to be known before signing", async () => {
  await open({
    "/update": json(
      offered({
        databaseChanges: true,
        macSteps: ["Allow the example helper"],
        testsNotRun: ["phone app", "helper"],
      })
    ),
  })
  expect(status()).toBe("A newer eido is ready")
  expect(card.all("h4").map((h) => h.textContent)).toEqual([
    "New",
    "Better",
    "Afterwards, for you",
  ])
  expect(card.text()).toContain("From aaaaaaa to bbbbbbb")
  expect(card.text()).not.toContain("tidy one thing")
  await card.press("5 smaller changes")
  expect(card.text()).toContain("tidy one thingtidy anotherand 3 more")
  expect(
    card.all('[aria-label="Before you install"] li').map((li) => li.textContent)
  ).toEqual([
    "It takes a few minutes. eido is away for about one of them.",
    "This version stores your data in a new form. A copy is made first, so eido can go back.",
    "Tests not run: phone app, helper. ",
  ])
  expect(card.text()).toContain("Allow the example helper")
})

test("a long list of news is folded in the chat and whole in full size", async () => {
  const news = Array.from({ length: 8 }, (_, n) => ({
    title: `Change ${String(n + 1)}`,
    text: `Why ${String(n + 1)}.`,
    kind: "new" as const,
  }))
  const table = { "/update": json(offered({ news })) }
  await open(table)
  expect(card.text()).not.toContain("Change 7")
  await card.press("2 more")
  expect(card.text()).toContain("Change 8")
  await card.render(<UpdateCard key="full" params={{}} size="full" />)
  expect(card.text()).toContain("Change 8Why 8.")
  expect(card.button("2 more")).toBeUndefined()
})

test("Look for updates asks once, shows that it looks, and then what it found", async () => {
  vi.useFakeTimers()
  const table: Table = { "/update": json(update()) }
  const gate = await open(table)
  expect(status()).toBe("")
  table["/update/look"] = () => {
    table["/update"] = json(update({ looking: true }))
    return Response.json({}, { status: 202 })
  }
  await card.press("Look for updates")
  expect(gate.posted("/update/look")).toEqual([{}])
  expect(status()).toBe("Looking for updates…")
  expect(card.button("Looking…")?.getAttribute("aria-disabled")).toBe("true")
  table["/update"] = json(update({ lookedAt: "2026-12-24T08:00:00.000Z" }))
  await card.pass(2_000)
  expect(status()).toBe("eido is up to date")
  expect(card.button("Look again")).toBeDefined()
})

test("a look too soon after the last one says so, for nothing else would change", async () => {
  const known = update({
    lookedAt: "2026-12-24T08:00:00.000Z",
    lookProblem: "checks_failed",
  })
  await open({
    "/update": json(known),
    "/update/look": () => Response.json(known, { status: 202 }),
  })
  await card.press("Look again")
  expect(card.region("outcome")).toBe(
    "eido looked less than a minute ago. Try again in a minute."
  )
})

test("a look the Mac refused says why", async () => {
  await open({
    "/update": json(update()),
    "/update/look": () => refusal(503, "busy", "an update is running"),
  })
  await card.press("Look for updates")
  expect(card.alert()).toBe("Not done: an update is running.")
})

test("the passkey signs exactly the offer on screen, then the card follows the update", async () => {
  const passkey = stubPasskey(() => Promise.resolve(new FakeCredential()))
  const table: Table = {
    "/update": json(offered()),
    "/update/prepare": json(prepared),
    "/update/complete": json({}, 202),
  }
  const gate = await open(table)
  await install()
  expect(gate.posted("/update/prepare")).toEqual([{ commit: NEWER }])
  expect(passkey).toHaveBeenCalledTimes(1)
  expect(gate.posted("/update/complete")).toEqual([
    {
      payload,
      authorization: {
        id: "ctl-9",
        nonce: "N".repeat(43),
        assertion: FAKE_ASSERTION,
      },
    },
  ])
  expect(title()).toBe("The Mac is starting the update")
})

test.each([
  [
    "another version, under its own right hash and challenge",
    {
      ...prepared,
      payload: payload.replace(NEWER, "c".repeat(40)),
      payloadHash:
        "769d206a205c18980b9d5e113718ec9871db4b0929ee8d15f2f4886ca42b5c4d",
      challenge: "8Qly8r5CXEGzs0uNYJZ4GoAg13sL2kW4r_W44eo8NX8",
    },
  ],
  [
    "a payload changed after it was hashed",
    { ...prepared, payload: payload.replace("2099", "2098") },
  ],
  ["another challenge", { ...prepared, challenge: "A".repeat(43) }],
  ["another ceremony", { ...prepared, target: "connector_pin:example" }],
])("never signs %s", async (_, altered) => {
  const passkey = stubPasskey(() => Promise.resolve(new FakeCredential()))
  const gate = await open({
    "/update": json(offered()),
    "/update/prepare": json(altered),
  })
  await install()
  expect(passkey).not.toHaveBeenCalled()
  expect(gate.posted("/update/complete")).toEqual([])
  expect(card.alert()).toBe(
    "The Mac prepared something other than what was shown, so nothing was signed. Check what is shown now, then try again."
  )
})

test("an offer that ran out is not signed; looking again is the way on", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-12-24T08:00:00.000Z") })
  const gate = await open({
    "/update": json(offered({ expiresAt: "2026-12-24T08:01:00.000Z" })),
  })
  expect(card.button("Install with passkey")).toBeDefined()
  // The Mac's clock is past it while this page has not drawn that yet.
  vi.setSystemTime(Date.parse("2026-12-24T08:01:00.000Z"))
  await install()
  expect(gate.posted("/update/prepare")).toEqual([])
  expect(card.region("outcome")).toBe("This offer ran out. Look again.")
  await card.pass(60_000)
  expect(card.button("Install with passkey")).toBeUndefined()
  expect(card.button("Look again")).toBeDefined()
})

test("a closed passkey sheet installs nothing", async () => {
  stubPasskey(() => Promise.reject(new Error("closed")))
  const gate = await open({
    "/update": json(offered()),
    "/update/prepare": json(prepared),
  })
  await install()
  expect(card.region("outcome")).toBe("Not signed. Nothing was installed.")
  expect(gate.posted("/update/complete")).toEqual([])
})

test.each([
  ["offline", offline, "eido did not answer. Nothing was installed."],
  [
    "a refusal in words",
    () => refusal(409, "forbidden", "the offer is not the newest."),
    "Not installed: the offer is not the newest.",
  ],
  [
    "a refusal without words",
    () => new Response("no", { status: 500 }),
    "The Mac refused the update. Nothing was installed.",
  ],
  [
    "a session that ended",
    () => refusal(401, "unauthenticated"),
    "You are signed out. Sign in, then try again.",
  ],
  [
    "an answer nobody can read",
    json({ odd: true }),
    "The answer could not be read. Nothing was installed.",
  ],
])("preparing meets %s", async (_, answer, message) => {
  await open({ "/update": json(offered()), "/update/prepare": answer })
  await install()
  expect(card.alert()).toBe(message)
})

test("a signature the Mac refused is told, and nothing is followed", async () => {
  stubPasskey(() => Promise.resolve(new FakeCredential()))
  await open({
    "/update": json(offered()),
    "/update/prepare": json(prepared),
    "/update/complete": () =>
      refusal(403, "verification_failed", "the signature does not verify"),
  })
  await install()
  expect(card.alert()).toBe("Not installed: the signature does not verify.")
})

test("eido goes away and comes back: no fault is shown, and the new version is loaded once", async () => {
  vi.useFakeTimers()
  const table: Table = { "/update": json(update({ run: run("building") })) }
  const gate = await open(table)
  expect(title()).toBe("Building the new version")
  expect(
    card.box().querySelector('[role="img"]')?.getAttribute("aria-label")
  ).toBe("Part 2 of 6")

  table["/update"] = json(update({ run: run("stopping") }))
  await card.pass(2_000)
  expect(title()).toBe("Stopping the old version")

  // The gate is gone first, then the web server with it.
  table["/update"] = () => new Response("", { status: 502 })
  await card.pass(10_000)
  table["/update"] = offline
  await card.pass(60_000)
  expect(status()).toBe(AWAY)
  expect(card.alert()).toBeUndefined()

  table["/update"] = json(update({ last: last() }))
  await card.pass(10_000)
  expect(replace.mock.calls).toEqual([["/?open=update"]])
  // Left for the new page to say and to mark.
  expect(gate.posted("/update/seen")).toEqual([])
  await card.pass(60_000)
  expect(replace).toHaveBeenCalledTimes(1)
})

test("away far too long says so, and what to do", async () => {
  vi.useFakeTimers()
  const table: Table = { "/update": json(update({ run: run("trying") })) }
  await open(table, "full")
  table["/update"] = offline
  await card.pass(4 * 60_000)
  expect(card.all("code")).toEqual([])
  await card.pass(2 * 60_000)
  expect(title()).toBe("This takes longer than it should")
  expect(card.all("code").map((c) => c.textContent)).toEqual([
    "pnpm stack:doctor",
  ])
  table["/update"] = json(update({ last: last() }))
  await card.pass(10_000)
  expect(replace.mock.calls).toEqual([["/?open=update&full=1"]])
})

test("a page loaded during the gap stays calm, and one loaded without an update does not", async () => {
  vi.useFakeTimers()
  const table: Table = { "/update": json(update({ run: run("trying") })) }
  await open(table)
  table["/update"] = offline
  await card.render(<UpdateCard key="loaded again" params={{}} size="card" />)
  expect(status()).toBe(AWAY)
  sessionStorage.clear()
  await card.render(<UpdateCard key="another day" params={{}} size="card" />)
  expect(card.alert()).toBe("eido is not answering on the Mac.")
})

test("an answer only the new version can give loads it", async () => {
  vi.useFakeTimers()
  const table: Table = { "/update": json(update({ run: run("starting") })) }
  await open(table)
  table["/update"] = json({ ...update(), somethingNew: true })
  await card.pass(2_000)
  expect(replace.mock.calls).toEqual([["/?open=update"]])
})

test("an update that went back is told on this page, and marked as seen once shown", async () => {
  vi.useFakeTimers()
  const table: Table = {
    "/update": json(update({ run: run("going-back") })),
    "/update/seen": json({}),
  }
  const gate = await open(table)
  expect(title()).toBe("Going back to the version before")
  // The banner and the page's own reload leave the page to this card for as long.
  expect(updateFollowed()).toBe(true)
  table["/update"] = json(
    update({
      last: last({
        result: "went_back",
        why: "did_not_start",
        news: [{ title: "Bills in view", text: "They show.", kind: "new" }],
      }),
    })
  )
  await card.pass(2_000)
  expect(status()).toBe(
    "The last update did not work, so eido went back to the version before it.Nothing was lost. The new version did not start."
  )
  // What it would have brought is not here, so it is not told as new.
  expect(card.text()).not.toContain("Bills in view")
  expect(replace).not.toHaveBeenCalled()
  expect(updateFollowed()).toBe(false)
  expect(gate.posted("/update/seen")).toEqual([{}])
  expect(card.button("Look for updates")).toBeDefined()
})

test("a version eido went back from comes back only when it is asked for", async () => {
  const table: Table = {
    "/update": json(
      update({ wentBackFrom: NEWER, lookedAt: "2026-12-24T08:00:00.000Z" })
    ),
  }
  table["/update/again"] = () => {
    table["/update"] = json({ ...offered(), wentBackFrom: NEWER })
    return new Response("{}", { status: 200 })
  }
  const gate = await open(table)
  expect(status()).toBe("The newest eido did not work on this Mac")
  expect(card.text()).toContain("eido went back from version bbbbbbb")
  expect(card.button("Look for a newer one")).toBeDefined()
  expect(card.button("Install with passkey")).toBeUndefined()
  await card.press("Try it again")
  expect(gate.posted("/update/again")).toEqual([{}])
  expect(card.button("Install with passkey")).toBeDefined()
  expect(card.text()).toContain("eido went back from this version last time.")
})

test("a version eido went back from says so again before it is signed", async () => {
  const went = last({ result: "went_back", why: "did_not_start", seen: true })
  await open({ "/update": json({ ...offered(), last: went }) })
  const before = () =>
    card.all('[aria-label="Before you install"] li').map((li) => li.textContent)
  expect(before()[0]).toBe(
    "eido went back from this version last time. Nothing was lost. The new version did not start."
  )
  // Also when another update has ended since, so only the version itself is remembered.
  await open({
    "/update": json({
      ...offered(),
      wentBackFrom: NEWER,
      last: { ...went, result: "nothing_changed", why: "disk_full" },
    }),
  })
  await card.render(<UpdateCard key="later" params={{}} size="card" />)
  expect(before()[0]).toBe("eido went back from this version last time.")
  // Another version has nothing to do with it.
  await open({
    "/update": json({ ...offered({ commit: "c".repeat(40) }), last: went }),
  })
  await card.render(<UpdateCard key="newer" params={{}} size="card" />)
  expect(before()).toEqual([
    "It takes a few minutes. eido is away for about one of them.",
  ])
})

test("the keyboard goes on from the title when the pressed button is gone", async () => {
  vi.useFakeTimers()
  const table: Table = { "/update": json(update()) }
  await open(table)
  table["/update/look"] = () => {
    table["/update"] = json(update({ looking: true }))
    return Response.json({}, { status: 202 })
  }
  card.button("Look for updates")?.focus()
  await card.press("Look for updates")
  // While it looks the button keeps the focus, though it takes no second press.
  expect(document.activeElement?.textContent).toBe("Looking…")
  table["/update"] = json(offered())
  await card.pass(2_000)
  expect(document.activeElement?.textContent).toBe("A newer eido is ready")
})

test("a gap while it builds is not called building", async () => {
  vi.useFakeTimers()
  const table: Table = { "/update": json(update({ run: run("building") })) }
  await open(table)
  table["/update"] = offline
  await card.pass(10_000)
  expect(status()).toBe(AWAY)
  // It has at least come to the part eido is stopped for.
  expect(
    card.box().querySelector('[role="img"]')?.getAttribute("aria-label")
  ).toBe("Part 3 of 6")
})

test("a signed update that never starts gives the offer back", async () => {
  vi.useFakeTimers()
  stubPasskey(() => Promise.resolve(new FakeCredential()))
  const old = last({ result: "nothing_changed", seen: true })
  await open({
    "/update": json({ ...offered(), last: old }),
    "/update/prepare": json(prepared),
    // The answer was lost on the way.
    "/update/complete": offline,
  })
  await install()
  expect(title()).toBe("The Mac is starting the update")
  await card.pass(2 * 60_000)
  expect(card.button("Install with passkey")).toBeDefined()
})

test("the new version says what is new, and stays on screen once it is seen", async () => {
  const table: Table = {
    "/update": json(update({ last: last({ news: offer().news }) })),
  }
  table["/update/seen"] = () => {
    table["/update"] = json(update({ last: last({ seen: true }) }))
    return Response.json({})
  }
  const gate = await open(table)
  expect(status()).toBe("eido is updated")
  expect(card.text()).toContain("Batches")
  await card.press("Look for updates")
  expect(gate.posted("/update/seen")).toEqual([{}])
  expect(status()).toBe("eido is updated")
})

test("an update that is stuck keeps its card until it is not, with the one command", async () => {
  await open({
    "/update": json(
      update({ last: last({ result: "stuck", why: "disk_full", seen: true }) })
    ),
  })
  expect(status()).toContain("could not go back by itself")
  expect(card.all("code").map((c) => c.textContent)).toEqual([
    "pnpm stack:update",
  ])
  expect(card.all("button").map((b) => b.getAttribute("aria-label"))).toEqual([
    "About Terminal on the Mac",
    "Copy the command",
  ])
})

test("an update that went back is not told again once it was seen", async () => {
  const gate = await open({
    "/update": json(
      update({
        last: last({ result: "went_back", why: "did_not_start", seen: true }),
      })
    ),
  })
  expect(status()).toBe("")
  expect(gate.posted("/update/seen")).toEqual([])
})

test("when eido cannot install by itself, the offer shows what to do in place of the passkey", async () => {
  await open({ "/update": json({ ...offered(), blocked: "disk_full" }) })
  expect(card.text()).toContain("Batches")
  expect(card.button("Install with passkey")).toBeUndefined()
  expect(card.text()).toContain("Make room on the Mac")
  expect(card.text()).toContain("Storage")
  expect(card.button("Look again")).toBeDefined()
})

test("with damaged settings it gives the health card's one step and no other", async () => {
  vi.useFakeTimers()
  const table: Table = {
    "/setup": json(
      setup({
        problems: told({
          check: "mac.settings",
          code: "damaged",
          detail: "EIDO_ASSISTANT_SURFACES",
        }),
      })
    ),
  }
  table["/update"] = () => refusal(502, "supervisor_failed")
  await open(table)
  expect(card.text()).toContain("eido cannot read all of its settings.")
  expect(card.text()).toContain("pnpm stack:setup")
  expect(card.text()).not.toContain("pnpm stack:doctor")
  expect(card.text()).not.toContain("cannot read.")
  expect(card.button("Retry")).toBeUndefined()

  // The settings are right again: the card comes back by itself.
  table["/update"] = json(update({ lookedAt: "2026-12-24T08:00:00.000Z" }))
  await card.pass(60_000)
  expect(status()).toBe("eido is up to date")
})

test("an answer that no setting explains keeps the card's own words", async () => {
  await open({
    "/update": () => refusal(502, "supervisor_failed"),
    "/setup": json(setup()),
  })
  expect(card.text()).toContain("eido sent an answer this page cannot read.")
  expect(card.button("Retry")).toBeDefined()
})
