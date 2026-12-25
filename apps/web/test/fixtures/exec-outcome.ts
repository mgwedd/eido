// Synthetic fixtures for the execution outcome section and the Queue banner. Imported by tests
// only; never by app code (the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.cjs).
import type { NotRunRow } from "../../components/exec-outcome-section"

const REFUSED_ID = "5d1c9a40-2b7e-4c38-8f16-a04e7b3d9c21"
const FAILED_ID = "7e2b6f13-91a4-4d85-b3c0-5f8a1d2e6b47"
const UNKNOWN_ID = "c3a85d72-6e0f-4b19-a7d4-90b2e1f58c36"

const refusedRow: NotRunRow = {
  id: REFUSED_ID,
  kind: "email.send",
  party: "eido",
  connector: "gmail",
  outcome: "refused",
  code: "policy_denied",
  at: "2026-10-18T09:04:12.000Z",
}
const failedRow: NotRunRow = {
  id: FAILED_ID,
  kind: "calendar.create",
  party: "claude",
  connector: "apple-eventkit",
  outcome: "failed",
  code: "connector_error",
  at: "2026-10-18T09:05:12.000Z",
}
const unknownRow: NotRunRow = {
  id: UNKNOWN_ID,
  kind: "email.send",
  party: "eido",
  outcome: "unknown",
  code: "outcome_unknown",
  at: "2026-10-18T09:06:12.000Z",
}

export { FAILED_ID, REFUSED_ID, UNKNOWN_ID, failedRow, refusedRow, unknownRow }
