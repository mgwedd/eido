// Synthetic fixtures for the execution outcome section and the Queue banner. Imported by tests
// only; never by app code (the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.cjs).
import type { GateAuditPage, GateIntentHistory } from "@eido/schemas"
import type { NotRunRow } from "../../components/exec-outcome-section"

type Entry = GateAuditPage["entries"][number]

const REFUSED_ID = "5d1c9a40-2b7e-4c38-8f16-a04e7b3d9c21"
const FAILED_ID = "7e2b6f13-91a4-4d85-b3c0-5f8a1d2e6b47"
const UNKNOWN_ID = "c3a85d72-6e0f-4b19-a7d4-90b2e1f58c36"
const DONE_ID = "e9f40b61-3c58-4a27-9d1e-7b6a2c8f0d53"

const hash = (seed: string) => seed.repeat(64).slice(0, 64)

function audit(
  seq: number,
  action: string,
  target: string,
  ts = "2026-10-18T09:04:12.000Z"
): Entry {
  return {
    seq,
    ts,
    actor: "gate",
    displayActor: "gate",
    action,
    target,
    detailHash: hash("d4e5f6a7"),
    undo: "none",
  }
}

/** The intent's history, oldest first, ending in `last`. */
function historyEndingIn(
  intentId: string,
  last: "approved" | "failed" | "executed"
): GateIntentHistory {
  const entries: GateIntentHistory["entries"] = [
    {
      at: "2026-10-18T09:00:00.000Z",
      from: null,
      to: "proposed",
      actor: "data-plane",
    },
    {
      at: "2026-10-18T09:03:00.000Z",
      from: "proposed",
      to: "approved",
      actor: "approver",
    },
  ]
  if (last !== "approved")
    entries.push({
      at: "2026-10-18T09:04:00.000Z",
      from: "approved",
      to: last,
      actor: "gate",
    })
  return { intentId, entries }
}

const refusedRow: NotRunRow = {
  id: REFUSED_ID,
  outcome: "refused",
  code: "policy_denied",
  ts: "2026-10-18T09:04:12.000Z",
}
const failedRow: NotRunRow = {
  id: FAILED_ID,
  outcome: "failed",
  code: "connector_error",
  ts: "2026-10-18T09:05:12.000Z",
}
const unknownRow: NotRunRow = {
  id: UNKNOWN_ID,
  outcome: "unknown",
  code: "outcome_unknown",
  ts: "2026-10-18T09:06:12.000Z",
}

export {
  DONE_ID,
  FAILED_ID,
  REFUSED_ID,
  UNKNOWN_ID,
  audit,
  failedRow,
  historyEndingIn,
  refusedRow,
  unknownRow,
}
