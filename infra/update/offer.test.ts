import { describe, expect, it } from "vitest"

import { validateStackUpdate, validateStackUpdateStart } from "@eido/schemas"

import { ACTIONS_APP_ID, type Ask } from "./checks.ts"
import type { Found } from "./history.ts"
import {
  checkApproval,
  createOffers,
  findNewer,
  offerPayload,
  OFFER_MS,
  stillGood,
  type Credential,
} from "./offer.ts"
import {
  createDevice,
  ORIGIN,
  RP_ID,
  signUpdate,
} from "./signing.test-support.ts"
import { NEW, OLD } from "./test-support.ts"

const found: Found = {
  from: OLD,
  commit: NEW,
  news: [],
  details: ["A change"],
  more: 0,
  databaseChanges: false,
  macSteps: [],
  testsNotRun: [],
  node: ">=24",
}

describe("the offer", () => {
  const offers = () => {
    let now = 1_000_000
    const made = createOffers(() => now)
    return {
      made,
      pass: (ms: number) => {
        now += ms
      },
    }
  }

  it("is one the schema knows, and is signed as sorted plain JSON", () => {
    const offer = offers().made.for(found)
    expect(
      validateStackUpdate({ daily: false, looking: false, offer })
    ).toMatchObject({ ok: true })
    expect(offer.id).toMatch(/^[\w-]{43}$/)
    expect(offerPayload(offer)).toBe(
      `{"action":"update.install","commit":"${NEW}","expiresAt":"${offer.expiresAt}","from":"${OLD}","offer":"${offer.id}"}`
    )
  })

  it("stays the same while it is shown, and is renewed before it runs out", () => {
    const { made, pass } = offers()
    const first = made.for(found)
    pass(OFFER_MS - 4 * 60_000)
    expect(made.for(found)).toBe(first)
    pass(2 * 60_000)
    const second = made.for(found)
    expect(second.id).not.toBe(first.id)
    // One at a time: the one before is gone with it.
    expect(made.standing(offerPayload(first))).toBeUndefined()
    expect(made.standing(offerPayload(second))).toBe(second)
    expect(made.for({ ...found, commit: "c".repeat(40) }).id).not.toBe(second.id)
  })

  it("stands for half an hour, for exactly its own text, and not after it was used", () => {
    const { made, pass } = offers()
    expect(made.standing("{}")).toBeUndefined()
    const offer = made.for(found)
    const payload = offerPayload(offer)
    expect(made.standing(payload)).toBe(offer)
    expect(made.standing(`${payload} `)).toBeUndefined()
    expect(
      made.standing(payload.replace(NEW, "c".repeat(40)))
    ).toBeUndefined()
    pass(OFFER_MS - 1)
    expect(made.standing(payload)).toBe(offer)
    pass(1)
    expect(made.standing(payload)).toBeUndefined()
    // Nor when the clock is set back to before it was made.
    pass(-2 * OFFER_MS)
    expect(made.standing(payload)).toBeUndefined()
    const next = made.for(found)
    made.clear()
    expect(made.standing(offerPayload(next))).toBeUndefined()
  })
})

describe("the owner's signature", () => {
  const device = createDevice()
  const offer = createOffers(Date.now).for(found)
  const other = createOffers(Date.now).for({ ...found, commit: "c".repeat(40) })
  const payload = offerPayload(offer)
  const webAuthn = { rpId: RP_ID, origin: ORIGIN }
  const key: Credential = {
    publicKey: device.publicKey,
    kind: "passkey",
    revoked: false,
  }

  it("is accepted from the owner's own key, passkey or device key", () => {
    const start = signUpdate(device, payload)
    expect(validateStackUpdateStart(start)).toMatchObject({ ok: true })
    expect(checkApproval(start, offer, webAuthn, key)).toEqual({ ok: true })
    expect(
      checkApproval(
        signUpdate(device, payload, { type: "eido.device.get" }),
        offer,
        webAuthn,
        { ...key, kind: "device" }
      )
    ).toEqual({ ok: true })
  })

  it.each<
    [string, Parameters<typeof signUpdate>[2], Credential | undefined, string]
  >([
    [
      "over another commit",
      { signed: offerPayload(other) },
      key,
      "wrong_challenge",
    ],
    [
      "over another change",
      { target: "policy:auto" },
      key,
      "wrong_challenge",
    ],
    [
      "from another page",
      { origin: "https://node.example.ts.net" },
      key,
      "wrong_origin",
    ],
    [
      "for another host",
      { rpId: "evil.example.invalid" },
      key,
      "wrong_rp_id",
    ],
    ["without a person", { flags: 0x04 }, key, "user_not_present"],
    ["without Face ID or a code", { flags: 0x01 }, key, "user_not_verified"],
    ["of a new key", { type: "webauthn.create" }, key, "wrong_type"],
    [
      "from a browser with a device's key",
      {},
      { ...key, kind: "device" },
      "wrong_type",
    ],
    [
      "from a device with a browser's key",
      { type: "eido.device.get" },
      key,
      "wrong_type",
    ],
    ["from a revoked key", {}, { ...key, revoked: true }, "revoked_key"],
    ["from a key nobody enrolled", {}, undefined, "unknown_key"],
    [
      "from somebody else's key",
      {},
      { ...key, publicKey: createDevice().publicKey },
      "bad_signature",
    ],
  ])("is refused %s", (_, change, credential, reason) => {
    const start = signUpdate(device, payload, change)
    expect(checkApproval(start, offer, webAuthn, credential)).toEqual({
      ok: false,
      reason,
    })
  })

  it("is refused when anything of the approval was swapped afterwards", () => {
    const start = signUpdate(device, payload)
    for (const swapped of [
      { ...start, approvalId: "another" },
      { ...start, nonce: "A".repeat(43) },
      {
        ...start,
        assertion: {
          ...start.assertion,
          signature: signUpdate(device, payload).assertion.signature,
        },
      },
    ])
      expect(checkApproval(swapped, offer, webAuthn, key).ok).toBe(false)
    // The text it came with counts for nothing: the offer's own is what is checked.
    expect(
      checkApproval(
        { ...start, payload: offerPayload(other) },
        offer,
        webAuthn,
        key
      ).ok
    ).toBe(true)
  })
})

const A = "1".repeat(40)
const B = "2".repeat(40)
/** main as a line of commits, oldest first. */
const line = (commits: string[], reachable = true) => ({
  fetchMain: () => Promise.resolve(reachable),
  main: () => Promise.resolve(commits.at(-1)),
  isAncestor: (older: string, newer: string) =>
    Promise.resolve(
      commits.includes(older) &&
        commits.includes(newer) &&
        commits.indexOf(older) <= commits.indexOf(newer)
    ),
  newer: (from: string) =>
    Promise.resolve(commits.slice(commits.indexOf(from) + 1).reverse()),
})
const github =
  (answers: Record<string, string | number | undefined>): Ask =>
  (url) => {
    const sha = /commits\/(\w+)/.exec(url)?.[1] ?? ""
    const says = answers[sha]
    if (says === "offline") return Promise.resolve(undefined)
    if (typeof says === "number")
      return Promise.resolve({ status: says, body: "{}" })
    const run = {
      name: "check",
      head_sha: sha,
      app: { id: ACTIONS_APP_ID },
      status: says === "running" ? "in_progress" : "completed",
      conclusion: says === "running" ? null : says,
    }
    return Promise.resolve({
      status: 200,
      body: JSON.stringify(
        says === undefined
          ? { total_count: 0, check_runs: [] }
          : { total_count: 1, check_runs: [run] }
      ),
    })
  }

describe("looking for a newer version", () => {
  it.each<
    [string, ReturnType<typeof line>, Record<string, string | number>, unknown]
  >([
    [
      "the newest that passed",
      line([OLD, A, B]),
      { [A]: "success", [B]: "success" },
      { kind: "found", commit: B, testsNotRun: [] },
    ],
    [
      "the one before while the newest is still tested",
      line([OLD, A, B]),
      { [A]: "success", [B]: "running" },
      { kind: "found", commit: A, testsNotRun: [] },
    ],
    [
      "the one before when the newest failed",
      line([OLD, A, B]),
      { [A]: "success", [B]: "failure" },
      { kind: "found", commit: A, testsNotRun: [] },
    ],
    ["nothing newer", line([OLD]), {}, { kind: "current" }],
    [
      "that the newest is still tested",
      line([OLD, A, B]),
      { [A]: "failure", [B]: "running" },
      { kind: "problem", problem: "checks_waiting" },
    ],
    [
      "that the newest failed",
      line([OLD, B]),
      { [B]: "timed_out" },
      { kind: "problem", problem: "checks_failed" },
    ],
    [
      "that GitHub refused",
      line([OLD, B]),
      { [B]: 403 },
      { kind: "problem", problem: "github_refused" },
    ],
    [
      "that GitHub went away between two questions",
      line([OLD, B]),
      { [B]: "offline" },
      { kind: "problem", problem: "offline" },
    ],
    [
      "that there is no network",
      line([OLD, B], false),
      {},
      { kind: "problem", problem: "offline" },
    ],
    [
      "that main does not have the running version any more",
      line([A, B]),
      { [B]: "success" },
      { kind: "problem", problem: "not_on_main" },
    ],
    [
      "that the mirror has no main",
      line([]),
      {},
      { kind: "problem", problem: "offline" },
    ],
  ])("finds %s", async (_, source, answers, expected) => {
    expect(await findNewer(source, github(answers), OLD)).toEqual(expected)
  })

  it("passes over a commit the running version was never part of", async () => {
    const source = {
      ...line([OLD, A, B]),
      isAncestor: (older: string, newer: string) =>
        Promise.resolve(!(older === OLD && newer === A)),
    }
    expect(
      await findNewer(source, github({ [A]: "success", [B]: "failure" }), OLD)
    ).toEqual({ kind: "problem", problem: "checks_failed" })
    const only = { ...source, newer: () => Promise.resolve([A]) }
    expect(await findNewer(only, github({ [A]: "success" }), OLD)).toEqual({
      kind: "current",
    })
  })

  it.each<
    [
      string,
      ReturnType<typeof line>,
      Record<string, string | number>,
      string | undefined,
    ]
  >([
    ["is still good", line([OLD, NEW, B]), { [NEW]: "success" }, undefined],
    ["was taken off main", line([OLD, B]), { [NEW]: "success" }, "not_on_main"],
    [
      "no longer follows the running one",
      line([NEW, OLD]),
      { [NEW]: "success" },
      "not_on_main",
    ],
    [
      "failed a test run again since",
      line([OLD, NEW]),
      { [NEW]: "failure" },
      "checks_failed",
    ],
    ["is tested again", line([OLD, NEW]), { [NEW]: "running" }, "checks_waiting"],
    ["cannot be asked about", line([OLD, NEW]), { [NEW]: 500 }, "github_refused"],
    ["lost the network", line([OLD, NEW]), { [NEW]: "offline" }, "offline"],
    ["has no network", line([OLD, NEW], false), {}, "offline"],
  ])(
    "right before installing, the approved commit %s",
    async (_, source, answers, problem) => {
      expect(await stillGood(source, github(answers), OLD, NEW)).toBe(problem)
    }
  )
})
