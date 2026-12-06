import { afterEach, describe, expect, test } from "vitest"
import { GateRequestError } from "@eido/gate"
import type { IntentProposal, ProposeResult } from "@eido/gate"
import type { DatabaseSync } from "node:sqlite"
import { createConfirmCardResolver } from "../api/confirm-card-route"
import { fixture, putDoc, unconfirmedAmount } from "../brief/brief.test-support"
import { fakeGate } from "../propose/propose.test-support"
import { createCardBuilders } from "./cards"
import { scanLedgerEvents } from "./scan"
import { triageTick } from "./tick"
import { CONFIG, NOW, rows } from "./triage.test-support"

let active: DatabaseSync | undefined
afterEach(() => {
  active?.close()
  active = undefined
})

/**
 * The fake gate, with every `propose` held until `release`: a second path can run while the first
 * is still waiting for its answer. `proposing` resolves once the first proposal reaches the gate.
 */
function heldGate() {
  const gate = fakeGate()
  let release: () => void = () => undefined
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let reached: () => void = () => undefined
  const proposing = new Promise<void>((resolve) => {
    reached = resolve
  })
  return {
    proposals: gate.proposals,
    status: gate.status,
    release,
    proposing,
    propose: async (proposal: IntentProposal): Promise<ProposeResult> => {
      const stored = gate.propose(proposal)
      reached()
      await released
      return stored
    },
  }
}

async function setup() {
  const f = await fixture()
  active = f.db
  const doc = putDoc(f.db, f.entityId, "confirm-source", NOW.toISOString())
  const id = await unconfirmedAmount(f.db, doc, 0.4)
  await scanLedgerEvents(f.db, NOW, CONFIG)
  return { db: f.db, id }
}

const tickOf = (db: DatabaseSync, gate: ReturnType<typeof heldGate>) =>
  triageTick(
    { db, gate, cards: createCardBuilders(db, NOW, CONFIG) },
    NOW,
    CONFIG
  )

const routeOf = (db: DatabaseSync, gate: ReturnType<typeof heldGate>) =>
  createConfirmCardResolver({
    db,
    gate,
    config: () => Promise.resolve(CONFIG),
    now: () => NOW,
  })

describe("one pending confirm card per field", () => {
  test("a route call made while a tick is proposing sends one proposal and returns the tick's card", async () => {
    const { db, id } = await setup()
    const gate = heldGate()
    const tick = tickOf(db, gate)
    await gate.proposing
    const route = routeOf(db, gate)(id)
    gate.release()
    const [ticked, routed] = await Promise.all([tick, route])
    expect(gate.proposals).toHaveLength(1)
    expect(ticked.cards).toBe(1)
    expect(routed).toMatchObject({
      ok: true,
      status: 200,
      body: { intentId: "int_1", field: "amount", created: false },
    })
    expect(rows(db, "kind = 'confirm-field'")[0]).toMatchObject({
      disposition: "card",
      intent_id: "int_1",
    })
  })

  test("a tick run while the route is proposing sends no second proposal and takes the route's card", async () => {
    const { db, id } = await setup()
    const gate = heldGate()
    const route = routeOf(db, gate)(id)
    await gate.proposing
    const tick = tickOf(db, gate)
    gate.release()
    const [routed, ticked] = await Promise.all([route, tick])
    expect(gate.proposals).toHaveLength(1)
    expect(routed).toMatchObject({
      ok: true,
      status: 201,
      body: { intentId: "int_1", field: "amount", created: true },
    })
    expect(ticked.cards).toBe(1)
    expect(rows(db, "kind = 'confirm-field'")[0]).toMatchObject({
      disposition: "card",
      intent_id: "int_1",
    })
  })

  test("the route returns the existing card, 200 created false, when the tick proposed first", async () => {
    const { db, id } = await setup()
    const gate = heldGate()
    gate.release()
    await tickOf(db, gate)
    expect(await routeOf(db, gate)(id)).toMatchObject({
      status: 200,
      body: { intentId: "int_1", created: false },
    })
    expect(gate.proposals).toHaveLength(1)
  })

  test("a tick leaves the field to a new card once the route's card is no longer pending", async () => {
    const { db, id } = await setup()
    const gate = heldGate()
    gate.release()
    // The route's card is stored, then the gate forgets it (its store was reset).
    await routeOf(db, gate)(id)
    const forgotten = {
      ...gate,
      status: () =>
        Promise.reject(
          new GateRequestError(404, "not_found", "no such intent")
        ),
    }
    await tickOf(db, forgotten)
    expect(gate.proposals).toHaveLength(2)
  })
})
