import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import type { KeyObject } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { validateIntent } from "@eido/schemas"
import type {
  GateAccessRules,
  ConnectorManifest,
  ConnectorOperation,
  GateDeviceRegistration,
  GateFileHelperResponse,
  GateFileRoots,
  Intent,
  GateAuditActor,
  GateTapRequest,
} from "@eido/schemas"
import { accessHash, accessLayers, accessTable } from "./access/layers"
import { issueNonce, verifyApproval } from "./approvals"
import type { ApprovalAssertion } from "./approvals"
import { append } from "./audit"
import { canonicalize, payloadHash } from "./canonical"
import { pinManifest, prepareManifestPin } from "./connectors"
import {
  prepareControlApproval,
  withControlApproval,
} from "./control-approvals"
import type {
  PreparedControlApproval,
  ControlAuthorization,
} from "./control-approvals"
import { openControlDb } from "./control-db"
import {
  MESSAGES_CONVERSATIONS_TARGET,
  messagesAllowlist,
} from "./messages/allowlist"
import type { FileHelper } from "./files/file-helper"
import { prepareFileRoots, setFileRoots } from "./files/file-roots"
import {
  loadPolicy,
  prepareSensitivityChange,
  setSensitivityOverrides,
  SENSITIVITY_OVERLAY_FILE,
} from "./policy"
import type {
  IntentKind,
  Policy,
  PolicyOptions,
  StoredAttendees,
} from "./policy"
import { beginRegistration, registerCredential } from "./credentials"
import type { Registration } from "./credentials"
import type { WebAuthnConfig } from "./webauthn"

// Test-only fixtures for the policy and intent tests: synthetic connectors (example.com hosts,
// made-up scopes) and one synthetic payload per verb. No real addresses, ids or tokens.

export const OWNER = "owner@example.com"
export const ALLOWED_ROOT = "notes"
// A marker no audit or history field may ever contain: it appears only in payload bodies.
export const BODY_MARKER = "lorem-ipsum-body-7f3a"
/** A well-formed raw-message hash that matches no message. */
export const SAMPLE_SHA256 = "0f".repeat(32)

type Op = Pick<
  ConnectorOperation,
  "name" | "intentKind" | "reversibility" | "defaultTier"
>

function op(
  name: string,
  intentKind: IntentKind,
  reversibility: ConnectorOperation["reversibility"],
  defaultTier: ConnectorOperation["defaultTier"]
): Op {
  return { name, intentKind, reversibility, defaultTier }
}

export function manifest(
  name: string,
  operations: readonly Op[],
  version = 1
): ConnectorManifest {
  return {
    name,
    version,
    description: `Synthetic ${name} connector for tests`,
    auth: { type: "oauth2", scopes: ["write"] },
    egress: {
      hosts: [
        {
          host: `${name}.example.com`,
          methods: ["POST"],
          pathPrefixes: ["/v1"],
        },
      ],
    },
    operations: operations.map((entry) => ({
      ...entry,
      effect: "write",
      sensitivity: "normal",
      untrustedOutput: false,
      authScopes: ["write"],
    })),
    triggers: [],
    ledgerMapping: { source: name, refField: "id" },
    health: {
      backoff: { baseMs: 500, maxMs: 60000, jitter: true },
      breaker: { failureThreshold: 3, halfOpenProbeAfterMs: 30000 },
    },
  }
}

export const MAIL_OPS: readonly Op[] = [
  op("save_draft", "email.draft", "reversible", "auto"),
  op("set_labels", "email.label", "reversible", "auto"),
  op("archive", "email.archive", "reversible", "auto"),
  op("mark_read", "email.markRead", "reversible", "auto"),
  op("sort", "email.sort", "reversible", "approval"),
  op("send", "email.send", "irreversible", "approval"),
  op("reply", "email.reply", "irreversible", "approval"),
  op("forward", "email.forward", "irreversible", "approval"),
  op("trash", "email.trash", "reversible", "approval"),
  op("restore_trash", "email.untrash", "reversible", "approval"),
]

export const CALENDAR_OPS: readonly Op[] = [
  op("create_event", "calendar.create", "reversible", "auto"),
  op("edit_event", "calendar.edit", "reversible", "auto"),
  op("cancel_event", "calendar.delete", "reversible", "auto"),
]

export const FILE_OPS: readonly Op[] = [
  op("create_file", "file.create", "reversible", "auto"),
  op("rename_file", "file.rename", "reversible", "auto"),
  op("move_file", "file.move", "reversible", "auto"),
  op("trash_file", "file.delete", "reversible", "approval"),
]

export const THINGS_OPS: readonly Op[] = [
  op("add_todo", "things.add_todo", "reversible", "auto"),
  op("update_todo", "things.update_todo", "irreversible", "approval"),
  op("schedule_todo", "things.schedule_todo", "irreversible", "approval"),
  op("complete_todo", "things.complete_todo", "irreversible", "approval"),
  op("cancel_todo", "things.cancel_todo", "irreversible", "approval"),
  op("add_project", "things.add_project", "irreversible", "approval"),
]

const ARGS = {
  "email.draft": {
    to: ["someone@example.com"],
    subject: "Hello",
    body: BODY_MARKER,
  },
  "email.label": { messageIds: ["msg-1"], add: ["work"] },
  "email.archive": { messageIds: ["msg-1"] },
  "email.markRead": { messageIds: ["msg-1"], read: true },
  "email.sort": {
    listSha256: SAMPLE_SHA256,
    count: 1,
    groups: [
      { name: "Receipts", count: 1, change: { to: "archive", read: true } },
    ],
  },
  "email.send": {
    to: ["someone@example.com"],
    subject: "Hello",
    body: BODY_MARKER,
  },
  "email.reply": {
    messageId: "msg-1",
    messageSha256: SAMPLE_SHA256,
    replyAll: false,
    to: ["someone@example.com"],
    body: BODY_MARKER,
  },
  "email.forward": {
    messageId: "msg-1",
    messageSha256: SAMPLE_SHA256,
    to: ["someone@example.com"],
  },
  "email.trash": { messageIds: ["msg-1"] },
  "email.untrash": {
    sourceIntentId: "trash-intent",
    messageIds: ["msg-1"],
    priorLabels: [{ messageId: "msg-1", labels: ["INBOX"] }],
  },
  "calendar.create": {
    entity: "personal",
    title: BODY_MARKER,
    start: "2026-10-20T09:00:00Z",
    end: "2026-10-20T10:00:00Z",
    allDay: false,
  },
  "calendar.edit": { eventUid: "evt-1", title: BODY_MARKER },
  "calendar.delete": { eventUid: "evt-1" },
  "reminder.create": { list: "Inbox", title: BODY_MARKER },
  "things.add_todo": { title: BODY_MARKER },
  "things.update_todo": { id: "todo-1", title: BODY_MARKER },
  "things.schedule_todo": { id: "todo-1", when: "today" },
  "things.complete_todo": { id: "todo-1" },
  "things.cancel_todo": { id: "todo-1" },
  "things.add_project": { title: BODY_MARKER },
  "file.create": { root: ALLOWED_ROOT, path: "a.txt", content: BODY_MARKER },
  "file.rename": { root: ALLOWED_ROOT, path: "a.txt", newName: "b.txt" },
  "file.move": { root: ALLOWED_ROOT, path: "a.txt", toPath: "old/a.txt" },
  "file.delete": { root: ALLOWED_ROOT, path: "a.txt" },
  "confirm.field": {
    extractionId: "ext-1",
    field: "amount",
    value: {
      raw: "$100.00",
      typed: { amount_minor: 10000, currency: "USD" },
    },
    source: {
      docSha256: SAMPLE_SHA256,
      start: 10,
      end: 17,
      page: 1,
      line: 2,
    },
    confidence: 0.75,
    threshold: 0.85,
    documentTitle: "Invoice #123",
    documentSource: "a scan",
  },
  "apple.event_create": {
    calendarId: "cal-1",
    title: "Calendar meeting",
    start: "2026-11-14T10:00:00Z",
    end: "2026-11-14T11:00:00Z",
    allDay: false,
  },
  "apple.event_update": {
    id: "event-1",
    calendarId: "cal-1",
    title: "Calendar meeting",
    start: "2026-11-14T10:00:00Z",
    end: "2026-11-14T11:00:00Z",
    allDay: false,
  },
  "apple.reminder_create": { listId: "list-1", title: "Call back" },
  "apple.reminder_complete": { id: "reminder-1" },
  "messages.send": {
    conversation: "iMessage;-;+15550100",
    to: "+15550100",
    service: "iMessage",
    text: "Running ten minutes late.",
  },
} satisfies { [K in IntentKind]: Extract<Intent, { kind: K }>["args"] }

/** A valid intent of `kind`, with `args` overriding the sample args; parsed, not cast. */
export function sample(
  kind: IntentKind,
  args: Readonly<Record<string, unknown>> = {}
): Intent {
  const result = validateIntent({
    kind,
    // The one kind that never goes without a connector.
    ...(kind === "email.sort" ? { connector: "mail" } : {}),
    args: { ...ARGS[kind], ...args },
  })
  if (!result.ok) {
    throw new Error(`fixture ${kind} is invalid: ${result.errors.join("; ")}`)
  }
  return result.value
}

export type Setup = {
  db: DatabaseSync
  dataDir: string
  options: PolicyOptions
  policy: Policy
  writeSensitivityOverlay: (value: unknown) => void
  cleanup: () => void
}

/** A stored-attendee reader over a fixed map; an unlisted event cannot be read. */
export function attendeeRecord(
  events: Readonly<Record<string, readonly string[]>>
): StoredAttendees {
  return (eventUid) => {
    const attendees = events[eventUid]
    return attendees === undefined ? { ok: false } : { ok: true, attendees }
  }
}

/**
 * A control DB with the mail, calendar, files and things fixtures pinned, and the policy loaded. The
 * sample event `evt-1` is stored with the owner as its only attendee.
 */
const pinnedDbs = new Map<string, Uint8Array>()

/**
 * A new control database in memory with these connectors pinned. Migrating one and signing its pins
 * takes longer than most tests, so each set of connectors is made once per file and copied.
 */
function pinnedDb(connectors: readonly ConnectorManifest[]): DatabaseSync {
  const key = JSON.stringify(connectors)
  let bytes = pinnedDbs.get(key)
  if (bytes === undefined) {
    const made = openControlDb(":memory:")
    for (const connector of connectors) signedPin(made, connector)
    bytes = made.serialize()
    made.close()
    pinnedDbs.set(key, bytes)
  }
  const db = new DatabaseSync(":memory:")
  db.deserialize(bytes)
  // The one setting of openControlDb that belongs to the connection and not to the database.
  db.exec("PRAGMA foreign_keys = ON")
  return db
}

export function setup(
  connectors: readonly ConnectorManifest[] = [
    manifest("mail", MAIL_OPS),
    manifest("calendar", CALENDAR_OPS),
    manifest("files", FILE_OPS),
    manifest("things", THINGS_OPS),
  ],
  storedAttendees: StoredAttendees = attendeeRecord({ "evt-1": [OWNER] })
): Setup {
  const dataDir = mkdtempSync(join(tmpdir(), "eido-gate-"))
  const db = pinnedDb(connectors)
  const options: PolicyOptions = {
    dataDir,
    ownerAddresses: [OWNER],
    allowedRoots: [ALLOWED_ROOT],
    storedAttendees,
  }
  return {
    db,
    dataDir,
    options,
    policy: loadPolicy(db, options).policy,
    writeSensitivityOverlay: (value) =>
      writeFileSync(
        join(dataDir, SENSITIVITY_OVERLAY_FILE),
        typeof value === "string" ? value : JSON.stringify(value),
        { mode: 0o600 }
      ),
    cleanup: () => {
      db.close()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

export type AuditRow = {
  seq: number
  actor: string
  action: string
  target: string
  detail_hash: string
}

export function auditRows(db: DatabaseSync): AuditRow[] {
  return db
    .prepare(
      "SELECT seq, actor, action, target, detail_hash FROM audit_log ORDER BY seq"
    )
    .all()
    .map((row) => ({
      seq: Number(row["seq"]),
      actor: String(row["actor"]),
      action: String(row["action"]),
      target: String(row["target"]),
      detail_hash: String(row["detail_hash"]),
    }))
}

/** Every column of every audit_log and intent_events row, as one string. */
export function loggedText(db: DatabaseSync): string {
  const audit = db.prepare("SELECT * FROM audit_log").all()
  const events = db.prepare("SELECT * FROM intent_events").all()
  return JSON.stringify([audit, events])
}

// A test WebAuthn authenticator: an ES256 key pair from node:crypto that crafts
// authenticatorData and clientDataJSON byte for byte, so each check can be broken on its own.
// The relying party is a synthetic host; nothing here talks to a browser or network.

export const WEBAUTHN: WebAuthnConfig = {
  rpId: "eido.example.invalid",
  origin: "https://eido.example.invalid",
}

export const FLAG_UP = 0x01
const FLAG_UV = 0x04
const FLAG_AT = 0x40
export const FLAGS_UP_UV = FLAG_UP | FLAG_UV

export type TestAuthenticator = {
  credentialId: string
  publicKey: string
  privateKey: KeyObject
}

export function testAuthenticator(): TestAuthenticator {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  })
  return {
    credentialId: randomBytes(16).toString("base64url"),
    publicKey: publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url"),
    privateKey,
  }
}

const digest = (data: Buffer | string) =>
  createHash("sha256").update(data).digest()

/**
 * The challenge as the device builds it: SHA-256 over the JSON array of the three strings,
 * written here with JSON.stringify (equal to RFC 8785 for these ASCII strings) rather than the
 * gate's canonicalize, so the test does not reuse the code under test.
 */
export function deviceChallenge(
  payloadHash: string,
  intentId: string,
  nonce: string
): string {
  return digest(JSON.stringify([payloadHash, intentId, nonce])).toString(
    "base64url"
  )
}

export type CeremonyOptions = {
  type?: string
  origin?: string
  crossOrigin?: boolean
  rpId?: string
  flags?: number
  signCount?: number
}

function authenticatorData(
  options: CeremonyOptions,
  defaultFlags: number,
  attested?: Buffer
): Buffer {
  const header = Buffer.alloc(37)
  digest(options.rpId ?? WEBAUTHN.rpId).copy(header, 0)
  header.writeUInt8(options.flags ?? defaultFlags, 32)
  header.writeUInt32BE(options.signCount ?? 0, 33)
  if (attested === undefined) return header
  const length = Buffer.alloc(2)
  length.writeUInt16BE(attested.length)
  // aaguid of zeros, the id, then a stand-in for the COSE key the gate does not read.
  return Buffer.concat([
    header,
    Buffer.alloc(16),
    length,
    attested,
    Buffer.from([0xa0]),
  ])
}

function clientData(
  type: string,
  challenge: string,
  options: CeremonyOptions
): Buffer {
  return Buffer.from(
    JSON.stringify({
      type: options.type ?? type,
      challenge,
      origin: options.origin ?? WEBAUTHN.origin,
      crossOrigin: options.crossOrigin ?? false,
    }),
    "utf8"
  )
}

/** A navigator.credentials.get response over `challenge` (base64url). */
export function assertion(
  auth: TestAuthenticator,
  challenge: string,
  options: CeremonyOptions = {}
): ApprovalAssertion {
  const authData = authenticatorData(options, FLAGS_UP_UV)
  const clientDataJSON = clientData("webauthn.get", challenge, options)
  const signature = sign(
    "sha256",
    Buffer.concat([authData, digest(clientDataJSON)]),
    auth.privateKey
  )
  return {
    credentialId: auth.credentialId,
    authenticatorData: authData.toString("base64url"),
    clientDataJSON: clientDataJSON.toString("base64url"),
    signature: signature.toString("base64url"),
  }
}

/**
 * A fake Secure Enclave device key (ADR 0016): a P-256 key pair whose credential id is
 * base64url(SHA-256(SPKI DER)), the binding the native app uses.
 */
export function testDeviceKey(): TestAuthenticator {
  const auth = testAuthenticator()
  return {
    ...auth,
    credentialId: digest(Buffer.from(auth.publicKey, "base64url")).toString(
      "base64url"
    ),
  }
}

/** The device key's enrolment envelope over `challenge`, signed by the key itself. */
export function deviceRegistration(
  key: TestAuthenticator,
  challenge: string,
  options: CeremonyOptions = {}
): GateDeviceRegistration {
  const signed = assertion(key, challenge, {
    type: "eido.device.create",
    ...options,
  })
  return {
    credentialId: key.credentialId,
    clientDataJSON: signed.clientDataJSON,
    authenticatorData: signed.authenticatorData,
    publicKey: key.publicKey,
    signature: signed.signature,
  }
}

/** A device key's approving assertion over `challenge`: clientData type `eido.device.get`. */
export function deviceAssertion(
  key: TestAuthenticator,
  challenge: string,
  options: CeremonyOptions = {}
): ApprovalAssertion {
  return assertion(key, challenge, { type: "eido.device.get", ...options })
}

/** A device key's login or step-up assertion over `challenge`: clientData type `eido.device.login`. */
export function deviceLogin(
  key: TestAuthenticator,
  challenge: string
): ApprovalAssertion {
  return assertion(key, challenge, { type: "eido.device.login" })
}

/** A real synthetic WebAuthn signature for a prepared control change. */
export function controlAuthorization(
  db: DatabaseSync,
  prepared: PreparedControlApproval
): ControlAuthorization & { credentialId: string } {
  const auth = testAuthenticator()
  db.prepare(
    "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
  ).run(auth.credentialId, auth.publicKey, new Date().toISOString())
  const challenge = digest(
    JSON.stringify([
      "eido.control.v1",
      prepared.purpose,
      prepared.target,
      prepared.id,
      prepared.payloadHash,
      prepared.nonce,
    ])
  ).toString("base64url")
  return {
    config: WEBAUTHN,
    credentialId: auth.credentialId,
    request: {
      id: prepared.id,
      nonce: prepared.nonce,
      assertion: assertion(auth, challenge),
    },
  }
}

export function signedPin(
  db: DatabaseSync,
  connector: ConnectorManifest,
  actor: GateAuditActor = "owner"
): void {
  const prepared = prepareManifestPin(db, connector)
  const authorization = controlAuthorization(db, prepared)
  try {
    pinManifest(db, connector, actor, authorization)
  } finally {
    db.prepare("DELETE FROM credentials WHERE credential_id = ?").run(
      authorization.credentialId
    )
  }
}

type OldOverlay = {
  version: number
  tiers: Partial<Record<IntentKind, "auto" | "approval">>
}

/**
 * The ceremony that signed a permission overlay before ADR 0023. No code writes that table any
 * more; the first access rules are worked out from what an owner's gate still holds there.
 */
export function preparePolicyChange(
  db: DatabaseSync,
  value: OldOverlay
): PreparedControlApproval {
  return prepareControlApproval(db, "policy.set", "permissions", value)
}

export function setPolicyOverrides(
  db: DatabaseSync,
  value: OldOverlay,
  actor: GateAuditActor,
  authorization?: ControlAuthorization
): void {
  const hash = payloadHash(value)
  withControlApproval(
    db,
    "policy.set",
    "permissions",
    hash,
    authorization,
    (approvalRefHash, approvalId) => {
      db.prepare(
        "INSERT INTO approved_policy (singleton, payload_json, payload_hash, approval_id) VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET payload_json = excluded.payload_json, payload_hash = excluded.payload_hash, approval_id = excluded.approval_id"
      ).run(canonicalize(value), hash, approvalId)
      const audit = append(db, {
        actor,
        action: "policy.changed",
        target: "permissions",
        detailHash: payloadHash({ policyHash: hash, approvalRefHash }),
      })
      return { result: undefined, auditSeq: audit.seq }
    }
  )
}

export function signedPolicy(
  db: DatabaseSync,
  value: OldOverlay,
  actor: GateAuditActor = "owner"
): void {
  const prepared = preparePolicyChange(db, value)
  const authorization = controlAuthorization(db, prepared)
  try {
    setPolicyOverrides(db, value, actor, authorization)
  } finally {
    db.prepare("DELETE FROM credentials WHERE credential_id = ?").run(
      authorization.credentialId
    )
  }
}

/** The owner's access rules (ADR 0023), signed. */
export function signedAccess(
  db: DatabaseSync,
  rules: Partial<GateAccessRules>
): void {
  const value = {
    rules: { edition: 1, dial: 0, groups: [], lines: [], ...rules },
    replaces: accessHash(accessLayers(db)),
  }
  const prepared = accessTable.prepare(db, value)
  const authorization = controlAuthorization(db, {
    ...prepared,
    purpose: "policy.set",
    target: "access-rules",
    payload: canonicalize(value),
  })
  try {
    accessTable.set(db, value, authorization)
  } finally {
    db.prepare("DELETE FROM credentials WHERE credential_id = ?").run(
      authorization.credentialId
    )
  }
}

/** The owner's choice of Messages conversations, signed. */
export function signedChoice(
  db: DatabaseSync,
  conversations: readonly string[]
): void {
  const value = { conversations: [...conversations] }
  const authorization = controlAuthorization(db, {
    ...messagesAllowlist.prepare(db, value),
    purpose: "policy.set",
    target: MESSAGES_CONVERSATIONS_TARGET,
    payload: canonicalize(value),
  })
  try {
    messagesAllowlist.set(db, value, authorization)
  } finally {
    db.prepare("DELETE FROM credentials WHERE credential_id = ?").run(
      authorization.credentialId
    )
  }
}

export function signedSensitivity(
  db: DatabaseSync,
  value: unknown,
  actor: GateAuditActor = "owner"
): void {
  const prepared = prepareSensitivityChange(db, value)
  const authorization = controlAuthorization(db, prepared)
  try {
    setSensitivityOverrides(db, value, actor, authorization)
  } finally {
    db.prepare("DELETE FROM credentials WHERE credential_id = ?").run(
      authorization.credentialId
    )
  }
}

/** A fake native helper that identifies exactly the given roots and refuses every other request. */
export function identifyingHelper(roots: GateFileRoots): FileHelper {
  return (request) => {
    const root = roots.roots.find(
      (r) => request.op === "identify" && r.root.path === request.path
    )?.root
    const reply: GateFileHelperResponse =
      root === undefined
        ? { ok: false, code: "not_found", message: "no such directory" }
        : {
            ok: true,
            op: "identify",
            canonicalPath: root.path,
            dev: root.dev,
            ino: root.ino,
          }
    return Promise.resolve(reply)
  }
}

/** Runs the real prepare, sign and store flow for these roots. */
export async function signedFileRoots(
  db: DatabaseSync,
  roots: GateFileRoots
): Promise<void> {
  const prepared = await prepareFileRoots(db, identifyingHelper(roots), {
    roots: roots.roots.map((r) => ({
      id: r.id,
      path: r.root.path,
      trashDir: r.root.trashDir,
    })),
  })
  const authorization = controlAuthorization(db, prepared)
  try {
    setFileRoots(db, roots, authorization)
  } finally {
    db.prepare("DELETE FROM credentials WHERE credential_id = ?").run(
      authorization.credentialId
    )
  }
}

/** A navigator.credentials.create response (attestation "none") over `challenge`. */
export function registration(
  auth: TestAuthenticator,
  challenge: string,
  options: CeremonyOptions & { attestedId?: Buffer; algorithm?: number } = {}
): Registration {
  const attested =
    options.attestedId ?? Buffer.from(auth.credentialId, "base64url")
  return {
    credentialId: auth.credentialId,
    clientDataJSON: clientData("webauthn.create", challenge, options).toString(
      "base64url"
    ),
    authenticatorData: authenticatorData(
      options,
      FLAGS_UP_UV | FLAG_AT,
      attested
    ).toString("base64url"),
    publicKey: auth.publicKey,
    publicKeyAlgorithm: options.algorithm ?? -7,
  }
}

/**
 * A listen address for a gate socket named `name` for the temp dir `dir`: a file in `dir` on
 * macOS and Linux, a named pipe on Windows, where a socket file path cannot be bound (ADR 0003).
 * The pipe name comes from the dir's own random name, so each test gets its own and one name in
 * one dir is one address.
 */
export function socketAddress(
  dir: string,
  name: string,
  platform: NodeJS.Platform = process.platform
): string {
  return platform === "win32"
    ? `\\\\.\\pipe\\eido-gate-${basename(dir)}-${name}`
    : join(dir, name)
}

/** What a tap on this step names while the owner has it on screen: the payload stored now. */
export const shownNow = (db: DatabaseSync, id: string): GateTapRequest => ({
  payloadHash: String(
    db.prepare("SELECT payload_hash FROM intents WHERE id = ?").get(id)?.[
      "payload_hash"
    ] ?? "0".repeat(64)
  ),
})

/** Enrols one passkey and answers with what signs an intent with it, as the owner's device does. */
export function passkeyApprover(db: DatabaseSync): (id: string) => void {
  const auth = testAuthenticator()
  const begun = beginRegistration(db, "admin")
  if (!begun.ok) throw new Error("enrolment refused")
  if (
    !registerCredential(
      db,
      WEBAUTHN,
      "admin",
      registration(auth, begun.challenge)
    ).ok
  )
    throw new Error("enrolment refused")
  return (id) => {
    const prepared = issueNonce(db, id)
    if (!prepared.ok) throw new Error(prepared.code)
    const result = verifyApproval(db, WEBAUTHN, {
      intentId: id,
      nonce: prepared.nonce,
      assertion: assertion(
        auth,
        deviceChallenge(prepared.payloadHash, id, prepared.nonce)
      ),
    })
    if (!result.ok) throw new Error("approval refused")
  }
}
