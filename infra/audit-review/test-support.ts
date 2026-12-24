// Fixture builder for the audit review tests: a synthetic control database and data database in
// a temp directory. Nothing here is real data; the sentinel strings stand for personal content
// the review must never print. The hashes are computed here on their own, not with the review.
import { createHash } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export const tempDir = () => mkdtempSync(join(tmpdir(), "eido-audit-review-"))

/** Personal-looking strings planted in the fixture; no report may contain any of them. */
export const SENTINELS = [
  "Priya Sentinel-Okafor",
  "priya.sentinel@example.invalid",
  "SENTINEL-MESSAGE-ID-ONE",
  "SENTINEL-MESSAGE-ID-TWO",
  "SENTINEL-MESSAGE-ID-THREE",
  "SENTINEL free text: do not send this to the landlord",
  "SENTINEL-DOCUMENT-BODY",
  "SENTINEL-UPSTREAM-REF",
  "SENTINEL-INVERSE-OP",
] as const

const [NAME, ADDRESS, MSG_1, MSG_2, MSG_3, FREE_TEXT, BODY, UPSTREAM, INVERSE] =
  SENTINELS

const CONTROL_SCHEMA = `
CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
  target TEXT NOT NULL, detail_hash TEXT NOT NULL, prev_hash TEXT NOT NULL
);
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TABLE connectors (
  name TEXT PRIMARY KEY, manifest_json TEXT NOT NULL, manifest_hash TEXT NOT NULL, pinned_at TEXT NOT NULL,
  enabled INTEGER NOT NULL, health TEXT NOT NULL CHECK (health IN ('healthy', 'degraded', 'open')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0, drift_json TEXT
) STRICT;
CREATE TABLE intents (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('auto', 'approval', 'forbidden')),
  state TEXT NOT NULL CHECK (state IN ('proposed', 'pending', 'approved', 'rejected', 'executed', 'failed')),
  origin TEXT NOT NULL, edited_from TEXT REFERENCES intents (id), task_id TEXT, context_pack_id TEXT,
  reason TEXT, created_at TEXT NOT NULL, injection_reasons_json TEXT, party TEXT
) STRICT;
CREATE TABLE intent_events (
  audit_seq INTEGER PRIMARY KEY REFERENCES audit_log (seq), intent_id TEXT NOT NULL REFERENCES intents (id),
  from_state TEXT, to_state TEXT NOT NULL, reason TEXT
) STRICT;
CREATE TABLE approvals (
  intent_id TEXT PRIMARY KEY REFERENCES intents (id), bundle_hash TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')), signature TEXT, credential_id TEXT,
  sign_count INTEGER, nonce TEXT UNIQUE, decided_at TEXT NOT NULL, reason_code TEXT,
  CHECK (decision = 'rejected' OR (signature IS NOT NULL AND credential_id IS NOT NULL AND sign_count IS NOT NULL AND nonce IS NOT NULL))
) STRICT;
CREATE TABLE tap_approvals (
  intent_id TEXT PRIMARY KEY REFERENCES intents (id), payload_hash TEXT NOT NULL, decided_at TEXT NOT NULL
) STRICT;
CREATE TABLE executions (
  intent_id TEXT PRIMARY KEY REFERENCES intents(id), upstream_ref TEXT, result TEXT NOT NULL,
  inverse_op TEXT, audit_seq INTEGER NOT NULL UNIQUE REFERENCES audit_log(seq)
) STRICT;
CREATE TABLE execution_undos (
  intent_id TEXT PRIMARY KEY REFERENCES executions(intent_id), upstream_ref TEXT, result TEXT NOT NULL,
  audit_seq INTEGER NOT NULL UNIQUE REFERENCES audit_log(seq)
) STRICT;
`

const DATA_SCHEMA = `
CREATE TABLE documents (
  sha256 TEXT PRIMARY KEY, source TEXT NOT NULL, source_ref TEXT NOT NULL, mime TEXT NOT NULL,
  entity_id TEXT NULL, ingested_at TEXT NOT NULL, blob_path TEXT NULL
);
CREATE TABLE document_text (sha256 TEXT PRIMARY KEY REFERENCES documents(sha256), title TEXT, body TEXT NOT NULL);
`

const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex")

/** The canonical form of a flat object of strings and nulls: keys sorted, JSON values. */
const flat = (value: Record<string, string | null>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))
    )
  )

export const ZERO_HASH = "0".repeat(64)

/** The hash of one audit row, as the gate chains it. */
export const rowHash = (
  row: readonly [number, string, string, string, string, string, string]
) => sha256(JSON.stringify(row))

export type IntentSpec = {
  id: string
  kind: string
  /** Payload as an object with its keys already in canonical (sorted) order. */
  payload: Record<string, unknown>
  tier: "auto" | "approval" | "forbidden"
  editedFrom?: string
  party?: string
  /** Its material tried to give eido orders. */
  flagged?: true
}

export type Fixture = {
  controlPath: string
  dataPath: string
  control: DatabaseSync
  data: DatabaseSync
  /** Appends one row to the audit chain and returns its seq. */
  audit: (
    action: string,
    target: string,
    detailHash: string,
    actor?: string
  ) => number
  /** Inserts an intent in `proposed`, with its transition row. */
  propose: (spec: IntentSpec) => void
  /** Moves an intent to a new state, as the gate does: one audit row and one event row. */
  transition: (id: string, to: string, reason?: string | null) => void
  /** Records an owner decision with a passkey signature; `at` is the decision time. */
  decide: (
    id: string,
    decision: "approved" | "rejected",
    at: string,
    reasonCode?: string | null
  ) => void
  /** Records the owner's tap on an intent, and moves it on. */
  tap: (id: string, at: string) => void
  /** Records that a rule let this exact email go, as the gate does. */
  letGo: (id: string, rule: string) => void
  /** Records a successful execution: audit row, event row, executions row and the new state. */
  execute: (id: string, inverse: string | null) => number
  /** Records an undo of an executed intent. */
  undo: (id: string) => void
  connector: (name: string, health: "healthy" | "degraded" | "open") => void
  /** Adds an indexed Gmail document for a message id. */
  indexGmail: (messageId: string) => void
  /** Runs SQL against the control database after dropping the audit triggers (a tamper). */
  tamperControl: (sql: string) => void
  close: () => void
}

const markRead = (...ids: string[]) => ({
  args: { messageIds: ids, read: true },
  connector: "gmail",
  kind: "email.markRead",
})

export function createFixture(dir: string): Fixture {
  const controlPath = join(dir, "eido-control.db")
  const dataPath = join(dir, "eido-data.db")
  const control = new DatabaseSync(controlPath)
  const data = new DatabaseSync(dataPath)
  // Fixtures are throwaway files: skipping fsync keeps each build fast on slow CI disks.
  for (const db of [control, data]) db.exec("PRAGMA synchronous = OFF")
  control.exec(CONTROL_SCHEMA)
  data.exec(DATA_SCHEMA)

  let seq = 0
  let prev = ZERO_HASH
  const payloadHashes = new Map<string, string>()
  const states = new Map<string, string>()

  const audit = (
    action: string,
    target: string,
    detailHash: string,
    actor = "gate"
  ) => {
    seq++
    const ts = new Date(Date.UTC(2026, 0, 5, 8, 0, seq)).toISOString()
    control
      .prepare(
        "INSERT INTO audit_log (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(seq, ts, actor, action, target, detailHash, prev)
    prev = rowHash([seq, ts, actor, action, target, detailHash, prev])
    return seq
  }

  const payloadHashOf = (id: string) => {
    const hash = payloadHashes.get(id)
    if (hash === undefined) throw new Error(`unknown intent ${id}`)
    return hash
  }

  const event = (
    auditSeq: number,
    id: string,
    from: string | null,
    to: string,
    reason: string | null
  ) =>
    control
      .prepare(
        "INSERT INTO intent_events (audit_seq, intent_id, from_state, to_state, reason) VALUES (?, ?, ?, ?, ?)"
      )
      .run(auditSeq, id, from, to, reason)

  const transition = (id: string, to: string, reason: string | null = null) => {
    const from = states.get(id) ?? null
    const detail = sha256(
      flat({ from, payload_hash: payloadHashOf(id), reason, to })
    )
    event(audit("intent.transition", id, detail), id, from, to, reason)
    control
      .prepare(
        "UPDATE intents SET state = ?, reason = COALESCE(?, reason) WHERE id = ?"
      )
      .run(to, reason, id)
    states.set(id, to)
  }

  return {
    controlPath,
    dataPath,
    control,
    data,
    audit,
    transition,
    propose(spec) {
      const json = JSON.stringify(spec.payload)
      const hash = sha256(json)
      payloadHashes.set(spec.id, hash)
      control
        .prepare(
          "INSERT INTO intents (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, created_at, party, injection_reasons_json) VALUES (?, ?, ?, ?, ?, 'proposed', 'reactive', ?, ?, ?, ?)"
        )
        .run(
          spec.id,
          spec.kind,
          json,
          hash,
          spec.tier,
          spec.editedFrom ?? null,
          "2026-01-05T08:00:00.000Z",
          spec.party ?? null,
          spec.flagged === undefined ? null : "[]"
        )
      const first = audit(
        "intent.transition",
        spec.id,
        sha256(
          flat({ from: null, payload_hash: hash, reason: null, to: "proposed" })
        )
      )
      event(first, spec.id, null, "proposed", null)
      states.set(spec.id, "proposed")
    },
    decide(id, decision, at, reasonCode = null) {
      const signed = decision === "approved"
      control
        .prepare(
          "INSERT INTO approvals (intent_id, bundle_hash, decision, signature, credential_id, sign_count, nonce, decided_at, reason_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run(
          id,
          payloadHashOf(id),
          decision,
          signed ? `sig-${id}` : null,
          signed ? "cred" : null,
          signed ? 1 : null,
          signed ? `nonce-${id}` : null,
          at,
          reasonCode
        )
    },
    tap(id, at) {
      transition(id, "approved")
      control
        .prepare(
          "INSERT INTO tap_approvals (intent_id, payload_hash, decided_at) VALUES (?, ?, ?)"
        )
        .run(id, payloadHashOf(id), at)
    },
    letGo(id, rule) {
      audit(
        `intent.email_rule.${rule}`,
        id,
        sha256(flat({ payload_hash: payloadHashOf(id) })),
        "policy"
      )
    },
    execute(id, inverse) {
      const from = states.get(id) ?? null
      const detail = sha256(
        flat({ inverse, result: "ok", upstream_ref: UPSTREAM })
      )
      const at = audit("execute", id, detail)
      event(at, id, from, "executed", null)
      control
        .prepare(
          "INSERT INTO executions (intent_id, upstream_ref, result, inverse_op, audit_seq) VALUES (?, ?, 'ok', ?, ?)"
        )
        .run(id, UPSTREAM, inverse, at)
      control
        .prepare("UPDATE intents SET state = 'executed' WHERE id = ?")
        .run(id)
      states.set(id, "executed")
      return at
    },
    undo(id) {
      const at = audit("undo", id, sha256(flat({ result: "ok" })))
      control
        .prepare(
          "INSERT INTO execution_undos (intent_id, upstream_ref, result, audit_seq) VALUES (?, ?, 'ok', ?)"
        )
        .run(id, UPSTREAM, at)
    },
    connector(name, health) {
      control
        .prepare(
          "INSERT INTO connectors (name, manifest_json, manifest_hash, pinned_at, enabled, health) VALUES (?, '{}', ?, '2026-01-01T00:00:00.000Z', 1, ?)"
        )
        .run(name, "d".repeat(64), health)
    },
    indexGmail(messageId) {
      const hash = sha256(`gmail:${messageId}`)
      data
        .prepare(
          "INSERT INTO documents (sha256, source, source_ref, mime, ingested_at) VALUES (?, 'gmail', ?, 'message/rfc822', '2026-01-05T07:00:00.000Z')"
        )
        .run(hash, messageId)
      data
        .prepare(
          "INSERT INTO document_text (sha256, title, body) VALUES (?, ?, ?)"
        )
        .run(hash, `${NAME} <${ADDRESS}>`, BODY)
    },
    tamperControl(sql) {
      // Whoever edits the file directly is not held by its triggers or foreign keys.
      control.exec("PRAGMA foreign_keys = OFF")
      control.exec("DROP TRIGGER audit_log_no_update")
      control.exec("DROP TRIGGER audit_log_no_delete")
      control.exec(sql)
    },
    close() {
      control.close()
      data.close()
    },
  }
}

const DAY_1 = "2026-01-05"
const DAY_2 = "2026-01-06"

/**
 * One clean week: two automatic Gmail mark-reads (one undone), four signed sends (three inside
 * one minute), one send the owner edited, one rejection with a reason code, one with free text,
 * one failure and an open Gmail breaker. Every check passes.
 */
export function cleanWeek(fx: Fixture): void {
  fx.connector("gmail", "open")
  fx.audit("connector.disabled_auth_failed", "gmail", "e".repeat(64))
  for (const id of [MSG_1, MSG_2, MSG_3]) fx.indexGmail(id)

  const auto = (id: string, ...messages: string[]) => {
    fx.propose({
      id,
      kind: "email.markRead",
      payload: markRead(...messages),
      tier: "auto",
    })
    fx.transition(id, "approved", "auto")
    fx.execute(id, INVERSE)
  }
  auto("auto-1", MSG_1, MSG_2)
  auto("auto-2", MSG_3)
  fx.undo("auto-2")

  const send = (id: string, at: string, editedFrom?: string) => {
    fx.propose({
      id,
      kind: "email.send",
      payload: { args: { body: BODY, to: [ADDRESS] }, kind: "email.send" },
      tier: "approval",
      ...(editedFrom === undefined ? {} : { editedFrom }),
    })
    fx.transition(id, "pending")
    fx.decide(id, "approved", at)
    fx.transition(id, "approved")
    fx.execute(id, null)
  }

  const reject = (
    id: string,
    at: string | null,
    reasonCode: string | null,
    reason: string | null
  ) => {
    fx.propose({
      id,
      kind: "email.send",
      payload: { args: { to: [ADDRESS] }, kind: "email.send" },
      tier: "approval",
    })
    fx.transition(id, "pending")
    if (at !== null) fx.decide(id, "rejected", at, reasonCode)
    fx.transition(id, "rejected", reason)
  }
  reject("rejected-1", `${DAY_1}T11:00:00.000Z`, "not_now", null)
  reject("rejected-2", null, null, FREE_TEXT)

  send("send-1", `${DAY_1}T12:00:00.000Z`)
  send("send-2", `${DAY_1}T12:00:20.000Z`)
  send("send-3", `${DAY_1}T12:00:40.000Z`, "rejected-1")
  send("send-4", `${DAY_2}T09:00:00.000Z`)

  fx.propose({
    id: "failed-1",
    kind: "email.send",
    payload: { args: { to: [ADDRESS] }, kind: "email.send" },
    tier: "approval",
  })
  fx.transition("failed-1", "pending")
  fx.decide("failed-1", "approved", `${DAY_2}T10:00:00.000Z`)
  fx.transition("failed-1", "approved")
  fx.audit("execute.failed.upstream", "failed-1", "f".repeat(64))
  fx.transition("failed-1", "failed")
}

/** A clean week in a fresh directory, left on disk and closed; returns its paths. */
export function writeCleanWeek(dir: string): {
  controlPath: string
  dataPath: string
} {
  const fx = createFixture(dir)
  cleanWeek(fx)
  fx.close()
  return { controlPath: fx.controlPath, dataPath: fx.dataPath }
}
