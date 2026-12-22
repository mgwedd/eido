import type { DatabaseSync } from "node:sqlite"
import { validateGateInferenceRoutes } from "@eido/schemas"
import type {
  GateInferenceRoutes,
  InferenceBucket,
  InferenceTaskKind,
  InferenceVendor,
} from "@eido/schemas"
import { append } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { ControlStateError, withControlView } from "../control-checkpoint"
import {
  approvedControlValue,
  controlApprovalChallenge,
  prepareControlApproval,
  withControlApproval,
} from "../control-approvals"
import type { ControlAuthorization } from "../control-approvals"

/** Every bucket list change is one signed policy.set ceremony on this target (ADR 0012). */
export const INFERENCE_ROUTES_TARGET = "inference-routes"
const ACTION = "inference.routes.changed"

/**
 * The task kinds that may go to any remote vendor (ADR 0012, decision 2). Adding a kind is a code
 * change with its own issue and review: no configuration, bucket or signed policy can add one,
 * and a bucket that assigns a vendor to any other kind is refused when it is prepared.
 */
export const REMOTE_ELIGIBLE_KINDS: readonly InferenceTaskKind[] =
  Object.freeze(["ask.plan"])

/** The one kind that can carry Proton mail off the Mac, and only as the exception below. */
export const PROTON_MAIL_KIND: InferenceTaskKind = "digest.summarize"

/**
 * The vendors that may summarize mail that came from Proton Mail (ADR 0012, Lumo amendment).
 * Lumo is Proton's own model, so the mail goes back to the company that already carried it. This
 * is the only exception to `REMOTE_ELIGIBLE_KINDS`, and like it, only a code change can widen it.
 */
export const PROTON_MAIL_VENDORS: readonly InferenceVendor[] = Object.freeze([
  "lumo",
])

/** Whether a bucket is exactly the Proton mail summary bucket: that one kind, that one source. */
export function isProtonMailBucket(
  bucket: Pick<InferenceBucket, "kinds" | "sources">
): boolean {
  return (
    bucket.kinds.length === 1 &&
    bucket.kinds[0] === PROTON_MAIL_KIND &&
    bucket.sources?.length === 1 &&
    bucket.sources[0] === "proton-mail"
  )
}

/** The most buckets in a list (the schema's `maxItems`; a test holds the two together). */
export const MAX_BUCKETS = 16

/** The most escalation steps in one bucket (the schema's `maxItems`; a test holds them together). */
export const MAX_ESCALATION_STEPS = 2

/** A bucket list the gate refuses to prepare or store. The message is safe to show the owner. */
export class InferenceRoutesInvalid extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InferenceRoutesInvalid"
  }
}

/** A stored bucket list that no longer matches its signed approval, so it is not served. */
export class InferenceRoutesUnverified extends Error {
  constructor() {
    super("the stored inference routes do not match their signed approval")
    this.name = "InferenceRoutesUnverified"
  }
}

/**
 * Parses a bucket list: the schema, then the rules the schema cannot say. Bucket names are
 * unique, a bucket names each kind once, and a vendor provider takes only remote-eligible kinds,
 * whether it is the bucket's provider or one of its `escalateTo` steps (the first refused kind
 * is named). The local providers take any kind. The one exception is the Proton mail summary
 * bucket, which a vendor in `PROTON_MAIL_VENDORS` may serve; `sources` belongs to that bucket
 * alone, so a list cannot say it narrows something it does not. Headroom has no Lumo route, so a
 * Lumo provider never takes `headroomProxy`.
 */
export function checkedInferenceRoutes(value: unknown): GateInferenceRoutes {
  const parsed = validateGateInferenceRoutes(value)
  if (!parsed.ok)
    throw new InferenceRoutesInvalid(
      `invalid inference routes: ${parsed.errors.slice(0, 3).join("; ")}`
    )
  const names = new Set<string>()
  for (const bucket of parsed.value.buckets) {
    if (names.has(bucket.name))
      throw new InferenceRoutesInvalid(
        `invalid inference routes: bucket name "${bucket.name}" is used twice`
      )
    names.add(bucket.name)
    if (new Set(bucket.kinds).size !== bucket.kinds.length)
      throw new InferenceRoutesInvalid(
        `invalid inference routes: bucket "${bucket.name}" names a kind twice`
      )
    const mail = isProtonMailBucket(bucket)
    const vendors = [bucket.provider, ...(bucket.escalateTo ?? [])].filter(
      (provider) => typeof provider !== "string"
    )
    if (bucket.sources !== undefined && (!mail || vendors.length === 0))
      throw new InferenceRoutesInvalid(
        `invalid inference routes: bucket "${bucket.name}" names a source, which only a vendor's ${PROTON_MAIL_KIND} bucket takes`
      )
    for (const provider of vendors) {
      if (provider.vendor === "lumo" && provider.headroomProxy === true)
        throw new InferenceRoutesInvalid(
          `invalid inference routes: bucket "${bucket.name}" sends lumo through Headroom, which has no route for it`
        )
      if (mail && PROTON_MAIL_VENDORS.includes(provider.vendor)) continue
      const refused = bucket.kinds.find(
        (k) => !REMOTE_ELIGIBLE_KINDS.includes(k)
      )
      if (refused !== undefined)
        throw new InferenceRoutesInvalid(
          `invalid inference routes: bucket "${bucket.name}" assigns ${provider.vendor} to ${refused}, which may not leave the Mac`
        )
    }
  }
  return parsed.value
}

/** Prepares the signed ceremony over exactly this list; the list is the whole replacement. */
export function prepareInferenceRoutes(db: DatabaseSync, value: unknown) {
  const routes = checkedInferenceRoutes(value)
  const prepared = prepareControlApproval(
    db,
    "policy.set",
    INFERENCE_ROUTES_TARGET,
    routes
  )
  return { ...prepared, challenge: controlApprovalChallenge(prepared), routes }
}

/** Replaces the stored list only inside a verified, single-use owner approval of this exact list. */
export function setInferenceRoutes(
  db: DatabaseSync,
  value: unknown,
  authorization?: ControlAuthorization
): void {
  const routes = checkedInferenceRoutes(value)
  const hash = payloadHash(routes)
  withControlApproval(
    db,
    "policy.set",
    INFERENCE_ROUTES_TARGET,
    hash,
    authorization,
    (approvalRefHash, approvalId) => {
      db.prepare(
        "INSERT INTO approved_inference_routes (singleton, payload_json, payload_hash, approval_id) VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET payload_json = excluded.payload_json, payload_hash = excluded.payload_hash, approval_id = excluded.approval_id"
      ).run(canonicalize(routes), hash, approvalId)
      const audit = append(db, {
        actor: "approver",
        action: ACTION,
        target: INFERENCE_ROUTES_TARGET,
        detailHash: payloadHash({ routesHash: hash, approvalRefHash }),
      })
      return { result: undefined, auditSeq: audit.seq }
    }
  )
}

/**
 * The approved bucket list, re-verified against its signed approval, its audit row and the chain
 * on every call. No stored list is an empty one (everything runs local). A stored list that is
 * tampered, unanchored, replaced out of ceremony or stale throws `InferenceRoutesUnverified`,
 * and an unverified control state throws `ControlStateError`: the gate then refuses to serve
 * the list rather than fall back, so a core with no list stays local and a core with a forged
 * one never sees it.
 */
export function approvedInferenceRoutes(db: DatabaseSync): GateInferenceRoutes {
  return withControlView(db, (view) => {
    const row = db
      .prepare(
        "SELECT payload_json, payload_hash, approval_id FROM approved_inference_routes WHERE singleton = 1"
      )
      .get()
    if (row === undefined) return { buckets: [] }
    const approvalId = String(row["approval_id"])
    try {
      if (view !== undefined && !view.approvalAnchored(approvalId))
        throw new InferenceRoutesUnverified()
      const routes = checkedInferenceRoutes(
        JSON.parse(String(row["payload_json"]))
      )
      const hash = payloadHash(routes)
      const latest = db
        .prepare(
          "SELECT id FROM control_approvals WHERE purpose = 'policy.set' AND target = ? AND used_at IS NOT NULL ORDER BY audit_seq DESC LIMIT 1"
        )
        .get(INFERENCE_ROUTES_TARGET)
      if (
        canonicalize(routes) !== row["payload_json"] ||
        hash !== row["payload_hash"] ||
        latest?.["id"] !== approvalId ||
        !approvedControlValue(
          db,
          approvalId,
          "policy.set",
          INFERENCE_ROUTES_TARGET,
          hash,
          ACTION,
          (approvalRefHash) =>
            payloadHash({ routesHash: hash, approvalRefHash })
        )
      )
        throw new InferenceRoutesUnverified()
      return routes
    } catch (error) {
      if (error instanceof ControlStateError) throw error
      throw new InferenceRoutesUnverified()
    }
  })
}
