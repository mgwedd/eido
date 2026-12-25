import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import type { KeyObject } from "node:crypto"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { createRequire } from "node:module"
import { createServer, request as httpRequest } from "node:http"
import type { IncomingHttpHeaders } from "node:http"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  GateUnavailableError,
  createInferenceClient,
  payloadHash,
} from "@eido/gate"
import type { InferenceClient } from "@eido/gate"
import {
  validateGateControlPrepared,
  validateGateInferenceRoutesPrepared,
} from "@eido/schemas"
import type { InferenceBucket, InferenceVendor } from "@eido/schemas"
import type { InferenceRequest, InferenceResult, ModelClient } from "./types"

// Test doubles for the routed-inference end-to-end verifier (#1133). The real gate runs as its
// own process on a temp control DB and temp sockets, as in `planes/spawn-planes.ts`; its vendor
// calls go through the Headroom seam (`EIDO_HEADROOM_URL`, a bucket's `headroomProxy`) to a fake
// vendor on 127.0.0.1, so no request leaves the machine and no real key exists. The owner's
// passkey is a synthetic ES256 key, registered by a row in the control DB (the gate's own
// fixtures do the same) and used to sign the real prepare and complete ceremonies over the
// gate's control socket. Test code only.

const GATE_SRC = dirname(createRequire(import.meta.url).resolve("@eido/gate"))
const NODE_FLAGS = ["--disable-warning=ExperimentalWarning", "--import"]
const GATE_MAIN = join(GATE_SRC, "main.ts")
const GATE_HOOKS = join(GATE_SRC, "ts-hooks.ts")

const READY_TIMEOUT_MS = 30_000
const POLL_MS = 50

/** A relying party for the gate's approval config; synthetic, so no real origin is involved. */
const WEBAUTHN_RP_ID = "eido.example.invalid"
const WEBAUTHN_ORIGIN = "https://eido.example.invalid"

const sha256 = (data: Buffer | string): Buffer =>
  createHash("sha256").update(data).digest()

function socketPath(tmpDir: string, name: string): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\eido-${name}-${String(process.pid)}-${String(Date.now())}`
    : join(tmpDir, `${name}.sock`)
}

export type Gate = {
  controlDb: string
  controlSocket: string
  /** Core's way to the gate: the same client core uses on the data-plane socket. */
  inference: InferenceClient
  /** The gate's stderr so far, for a failure message. */
  log: () => string
  stop: () => Promise<void>
}

function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve()
  return new Promise((resolve) => child.once("exit", () => resolve()))
}

/**
 * Starts the real gate in `tmpDir`. `headroomUrl` is where a bucket with `headroomProxy` is
 * sent: the fake vendor. The environment holds only what the gate needs.
 */
export async function startGate(
  tmpDir: string,
  headroomUrl: string
): Promise<Gate> {
  const controlDb = join(tmpDir, "eido-control.db")
  const dataSocket = socketPath(tmpDir, "gate")
  const controlSocket = socketPath(tmpDir, "control")
  const child = spawn(
    process.execPath,
    [...NODE_FLAGS, GATE_HOOKS, GATE_MAIN],
    {
      env: {
        EIDO_GATE_DATA_DIR: tmpDir,
        EIDO_GATE_SOCKET: dataSocket,
        EIDO_GATE_CONTROL_SOCKET: controlSocket,
        // A synthetic, file-backed vault private to this gate; no keychain is touched.
        EIDO_DEV_VAULT: "1",
        EIDO_GATE_VAULT_FILE: join(tmpDir, "test-vault.json"),
        EIDO_WEBAUTHN_RP_ID: WEBAUTHN_RP_ID,
        EIDO_WEBAUTHN_ORIGIN: WEBAUTHN_ORIGIN,
        EIDO_HEADROOM_URL: headroomUrl,
      },
      stdio: ["ignore", "ignore", "pipe"],
    }
  )
  let stderr = ""
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8")
  })
  const inference = createInferenceClient({ socketPath: dataSocket })
  const stop = async () => {
    const done = exited(child)
    child.kill("SIGTERM")
    await done
  }
  const deadline = Date.now() + READY_TIMEOUT_MS
  for (;;) {
    if (child.exitCode !== null)
      throw new Error(
        `the gate exited with ${String(child.exitCode)}: ${stderr}`
      )
    try {
      await inference.routes()
      break
    } catch (error) {
      if (!(error instanceof GateUnavailableError)) {
        await stop()
        throw error
      }
    }
    if (Date.now() > deadline) {
      await stop()
      throw new Error(`the gate did not start in time: ${stderr}`)
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  return {
    controlDb,
    controlSocket,
    inference,
    log: () => stderr,
    stop,
  }
}

export type ControlReply = { status: number; body: unknown }

/** One JSON request on the gate's control socket. */
export function controlRequest(
  gate: Pick<Gate, "controlSocket">,
  method: "GET" | "POST",
  path: string,
  body?: unknown
): Promise<ControlReply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = httpRequest(
      {
        socketPath: gate.controlSocket,
        method,
        path,
        headers:
          payload === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          const parsed: unknown = text === "" ? undefined : JSON.parse(text)
          resolve({ status: res.statusCode ?? 0, body: parsed })
        })
      }
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

type Authenticator = { credentialId: string; publicKey: string; key: KeyObject }

function newAuthenticator(): Authenticator {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  })
  return {
    credentialId: randomBytes(16).toString("base64url"),
    publicKey: publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url"),
    key: privateKey,
  }
}

type Ceremony = {
  id: string
  purpose: string
  target: string
  payloadHash: string
  nonce: string
}

/** What a control change carries: the ceremony id and nonce and the passkey's assertion. */
type Authorization = {
  id: string
  nonce: string
  assertion: {
    credentialId: string
    authenticatorData: string
    clientDataJSON: string
    signature: string
  }
}

/** The assertion over a ceremony, with the challenge the device builds from its fields. */
function assertionFor(
  auth: Authenticator,
  ceremony: Ceremony,
  signCount: number
): Authorization {
  const challenge = sha256(
    JSON.stringify([
      "eido.control.v1",
      ceremony.purpose,
      ceremony.target,
      ceremony.id,
      ceremony.payloadHash,
      ceremony.nonce,
    ])
  ).toString("base64url")
  const authData = Buffer.alloc(37)
  sha256(WEBAUTHN_RP_ID).copy(authData, 0)
  // User present and user verified.
  authData.writeUInt8(0x05, 32)
  authData.writeUInt32BE(signCount, 33)
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge,
      origin: WEBAUTHN_ORIGIN,
      crossOrigin: false,
    }),
    "utf8"
  )
  const signature = sign(
    "sha256",
    Buffer.concat([authData, sha256(clientDataJSON)]),
    auth.key
  )
  return {
    id: ceremony.id,
    nonce: ceremony.nonce,
    assertion: {
      credentialId: auth.credentialId,
      authenticatorData: authData.toString("base64url"),
      clientDataJSON: clientDataJSON.toString("base64url"),
      signature: signature.toString("base64url"),
    },
  }
}

/** Inserts a registered passkey row. The gate may hold a write lock, so the busy timeout is long. */
function registerCredential(controlDb: string, auth: Authenticator): void {
  const db = new DatabaseSync(controlDb, { timeout: 10_000 })
  try {
    db.prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
    ).run(auth.credentialId, auth.publicKey, new Date().toISOString())
  } finally {
    db.close()
  }
}

/**
 * The owner: a registered synthetic passkey that signs the gate's real ceremonies. Each method
 * runs prepare, signs what the gate prepared and sends the completion, and returns the
 * completion's reply. `forged` is a passkey the gate has never registered.
 */
export type Owner = {
  setRoutes: (buckets: readonly InferenceBucket[]) => Promise<ControlReply>
  setRoutesForged: (
    buckets: readonly InferenceBucket[]
  ) => Promise<ControlReply>
  /** Prepares a list and returns the gate's reply without signing it. */
  prepareRoutes: (buckets: readonly InferenceBucket[]) => Promise<ControlReply>
  setKey: (vendor: InferenceVendor, key: string) => Promise<ControlReply>
  /** Taking a key away needs no signature. */
  removeKey: (vendor: InferenceVendor) => Promise<ControlReply>
}

export function createOwner(gate: Gate): Owner {
  const registered = newAuthenticator()
  registerCredential(gate.controlDb, registered)
  const unregistered = newAuthenticator()
  // The gate accepts a count only above the stored one; every signature takes the next.
  let signCount = 0
  const nextCount = () => {
    signCount += 1
    return signCount
  }

  const prepareRoutes = async (buckets: readonly InferenceBucket[]) =>
    controlRequest(gate, "POST", "/inference/routes/prepare", {
      routes: { buckets },
      replaces: payloadHash(await gate.inference.routes()),
    })

  async function completeRoutes(
    buckets: readonly InferenceBucket[],
    auth: Authenticator
  ): Promise<ControlReply> {
    const prepared = await prepareRoutes(buckets)
    const checked = validateGateInferenceRoutesPrepared(prepared.body)
    if (!checked.ok)
      throw new Error(
        `the gate did not prepare the list: ${JSON.stringify(prepared)}`
      )
    return controlRequest(gate, "POST", "/inference/routes/complete", {
      routes: checked.value.routes,
      authorization: assertionFor(auth, checked.value, nextCount()),
    })
  }

  async function keyCeremony(vendor: InferenceVendor) {
    const prepared = await controlRequest(
      gate,
      "POST",
      "/inference/keys/prepare",
      { vendor, action: "set" }
    )
    const checked = validateGateControlPrepared(prepared.body)
    if (!checked.ok)
      throw new Error(
        `the gate did not prepare the key change: ${JSON.stringify(prepared)}`
      )
    return assertionFor(registered, checked.value, nextCount())
  }

  return {
    setRoutes: (buckets) => completeRoutes(buckets, registered),
    setRoutesForged: (buckets) => completeRoutes(buckets, unregistered),
    prepareRoutes,
    setKey: async (vendor, key) =>
      controlRequest(gate, "POST", "/inference/keys/set", {
        vendor,
        key,
        authorization: await keyCeremony(vendor),
      }),
    // Taking a key away only closes something, so it is not signed (ADR 0023).
    removeKey: (vendor) =>
      controlRequest(gate, "POST", "/inference/keys/remove", { vendor }),
  }
}

export type VendorRequestSeen = {
  method: string
  path: string
  headers: IncomingHttpHeaders
  body: string
}

export type VendorAnswer = { status: number; body: unknown }

export type FakeVendor = {
  /** `http://127.0.0.1:<port>`: the value for the gate's `EIDO_HEADROOM_URL`. */
  url: string
  seen: VendorRequestSeen[]
  close: () => Promise<void>
}

/** A vendor API on 127.0.0.1: records each request and answers from `answer`. */
export async function startFakeVendor(
  answer: (request: VendorRequestSeen) => VendorAnswer
): Promise<FakeVendor> {
  const seen: VendorRequestSeen[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const request: VendorRequestSeen = {
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }
      seen.push(request)
      const reply = answer(request)
      res.writeHead(reply.status, { "content-type": "application/json" })
      res.end(JSON.stringify(reply.body))
    })
  })
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  )
  const info = server.address()
  if (info === null || typeof info === "string")
    throw new Error("the fake vendor has no TCP port")
  return {
    url: `http://127.0.0.1:${String(info.port)}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

/** A reply in Anthropic's Messages shape. */
export const anthropicBody = (
  text: string,
  inputTokens: number,
  outputTokens: number
) => ({
  content: [{ type: "text", text }],
  usage: { input_tokens: inputTokens, output_tokens: outputTokens },
})

/** A reply in OpenAI's Chat Completions shape. */
export const openaiBody = (
  text: string,
  inputTokens: number,
  outputTokens: number
) => ({
  choices: [{ message: { role: "assistant", content: text } }],
  usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens },
})

export type AuditEntry = {
  seq: number
  actor: string
  action: string
  target: string
  detailHash: string
}

export type RemoteCallEntry = {
  auditSeq: number
  kind: string
  bucket: string | null
  vendor: string | null
  model: string | null
  inputTokens: number | null
  outputTokens: number | null
  outcome: string
  headroom: string
}

function withReadOnlyDb<T>(
  controlDb: string,
  read: (db: DatabaseSync) => T
): T {
  const db = new DatabaseSync(controlDb, { readOnly: true, timeout: 10_000 })
  try {
    return read(db)
  } finally {
    db.close()
  }
}

const optionalText = (value: unknown): string | null =>
  typeof value === "string" ? value : null

const optionalCount = (value: unknown): number | null =>
  value === null ? null : Number(value)

/** The gate's audit log in order, read without writing. */
export function readAudit(controlDb: string): AuditEntry[] {
  return withReadOnlyDb(controlDb, (db) =>
    db
      .prepare(
        "SELECT seq, actor, action, target, detail_hash FROM audit_log ORDER BY seq"
      )
      .all()
      .map((row) => ({
        seq: Number(row["seq"]),
        actor: String(row["actor"]),
        action: String(row["action"]),
        target: String(row["target"]),
        detailHash: String(row["detail_hash"]),
      }))
  )
}

/** The per-call detail rows the gate writes for each `inference.remote` audit entry. */
export function readRemoteCalls(controlDb: string): RemoteCallEntry[] {
  return withReadOnlyDb(controlDb, (db) =>
    db
      .prepare(
        "SELECT audit_seq, kind, bucket, vendor, model, input_tokens, output_tokens, outcome, headroom FROM inference_remote_calls ORDER BY audit_seq"
      )
      .all()
      .map((row) => ({
        auditSeq: Number(row["audit_seq"]),
        kind: String(row["kind"]),
        bucket: optionalText(row["bucket"]),
        vendor: optionalText(row["vendor"]),
        model: optionalText(row["model"]),
        inputTokens: optionalCount(row["input_tokens"]),
        outputTokens: optionalCount(row["output_tokens"]),
        outcome: String(row["outcome"]),
        headroom: String(row["headroom"]),
      }))
  )
}

/** Every column of the audit log and the call rows as one string, to look for text that must not be there. */
export function auditText(controlDb: string): string {
  return withReadOnlyDb(controlDb, (db) =>
    JSON.stringify([
      db.prepare("SELECT * FROM audit_log").all(),
      db.prepare("SELECT * FROM inference_remote_calls").all(),
    ])
  )
}

export type RecordingModel = ModelClient & { calls: InferenceRequest[] }

/** The llama.cpp client: records each request and answers with fixed text. */
export function recordingLocal(text: string): RecordingModel {
  const calls: InferenceRequest[] = []
  return {
    calls,
    complete: (req): Promise<InferenceResult> => {
      calls.push(req)
      return Promise.resolve({
        text,
        estimatedPromptTokens: 10,
        reportedPromptTokens: 12,
        truncationSuspected: false,
        finishReason: "stop",
      })
    },
  }
}
